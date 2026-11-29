//! Required output constraints are admission facts, never ranking preferences.
//! A local declaration is not supplier evidence and cannot repair a lossy codec.
use super::{list_provider_views, model_binding, Field, Owner, State};
use crate::{
    domain::{ChatRequest, Dialect},
    error::{GatewayError, Result},
    router::score::Candidate,
};
use serde_json::{json, Map, Value};
use sqlx::SqlitePool;

#[derive(Clone, Debug, Default)]
pub struct Requirements {
    structured: bool,
    audio: bool,
}
impl Requirements {
    pub fn from_request(req: &ChatRequest) -> Result<Self> {
        let structured = match req.extra.get("response_format").filter(|v| !v.is_null()) {
            None => false,
            Some(format) => match format.get("type").and_then(Value::as_str) {
                Some("text") => false,
                Some("json_object") => true,
                Some("json_schema")
                    if format
                        .get("json_schema")
                        .and_then(|s| s.get("schema"))
                        .is_some() =>
                {
                    true
                }
                _ => return Err(unavailable("structured_output_format_unsupported")),
            },
        };
        let audio = audio_modality(req.extra.get("modalities"))?;
        // parallel_tool_calls=true permits parallelism; it does not require it.
        // No public mandatory-parallel field is invented here.
        Ok(Self { structured, audio })
    }
    pub fn is_empty(&self) -> bool {
        !self.structured && !self.audio
    }
    pub fn needs_early_check(&self, providers: &[crate::domain::Provider]) -> bool {
        !self.is_empty()
            || providers.iter().any(|p| {
                p.models.iter().any(|m| {
                    m.overrides
                        .as_ref()
                        .and_then(|v| v.extra_body.as_ref())
                        .and_then(|v| v.get("modalities"))
                        .is_some_and(|v| !v.is_null())
                })
            })
    }
    pub fn error(&self) -> GatewayError {
        unavailable(if self.audio {
            "audio_output_unavailable"
        } else if self.structured {
            "structured_output_unavailable"
        } else {
            "output_transport_unsupported"
        })
    }
    pub fn wire_issue(&self, req: &ChatRequest, c: &Candidate) -> Option<&'static str> {
        let extra = c
            .model
            .overrides
            .as_ref()
            .and_then(|o| o.extra_body.as_ref());
        let override_audio = audio_modality(extra.and_then(|v| v.get("modalities")));
        if self.audio || override_audio.unwrap_or(true) {
            // ChatResponse/stream events have no output-audio payload. Never send
            // a request whose output the gateway would silently discard.
            return Some("output_transport_unsupported");
        }
        if !self.structured {
            return None;
        }
        if c.provider.runtime_id.is_some()
            || !matches!(c.provider.dialect, Dialect::OpenAI | Dialect::Responses)
        {
            return Some("output_transport_unsupported");
        }
        let expected = req.extra.get("response_format")?;
        let conflict = match c.provider.dialect {
            Dialect::OpenAI => extra
                .and_then(|v| v.get("response_format"))
                .is_some_and(|v| v != expected),
            Dialect::Responses => extra
                .and_then(|v| v.get("text"))
                .is_some_and(|v| v.get("format") != Some(&responses_format(expected))),
            _ => false,
        };
        conflict.then_some("required_output_override_conflict")
    }
}
fn unavailable(kind: &'static str) -> GatewayError {
    GatewayError::CapabilityUnavailable { kind: kind.into() }
}
fn audio_modality(value: Option<&Value>) -> Result<bool> {
    match value.filter(|v| !v.is_null()) {
        None => Ok(false),
        Some(Value::Array(values))
            if values
                .iter()
                .all(|v| matches!(v.as_str(), Some("text" | "audio"))) =>
        {
            Ok(values.iter().any(|v| v.as_str() == Some("audio")))
        }
        _ => Err(unavailable("output_modalities_invalid")),
    }
}

/// Normalize the public Responses field without losing the required schema.
pub fn responses_extra(body: &Value) -> Result<Map<String, Value>> {
    if audio_modality(body.get("modalities"))? {
        return Err(unavailable("audio_output_unavailable"));
    }
    let mut extra = Map::new();
    if let Some(v) = body.get("reasoning") {
        extra.insert("reasoning".into(), v.clone());
    }
    if let Some(format) = body
        .get("text")
        .and_then(|v| v.get("format"))
        .filter(|v| !v.is_null())
    {
        let normalized = match format.get("type").and_then(Value::as_str) {
            Some("json_schema") if format.get("schema").is_some() => {
                let mut schema = format.as_object().cloned().unwrap_or_default();
                schema.remove("type");
                json!({"type":"json_schema", "json_schema":schema})
            }
            Some("text" | "json_object") => format.clone(),
            _ => return Err(unavailable("structured_output_format_unsupported")),
        };
        extra.insert("response_format".into(), normalized);
    }
    Ok(extra)
}
pub fn responses_format(format: &Value) -> Value {
    if format.get("type").and_then(Value::as_str) == Some("json_schema") {
        let mut flat = format
            .get("json_schema")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        flat.insert("type".into(), json!("json_schema"));
        Value::Object(flat)
    } else {
        format.clone()
    }
}

/// Existing native codecs do not translate these fields. Reject before they
/// disappear in normalization and before any preflight/search/model operation.
pub fn reject_untranslated(body: &Value, dialect: Dialect) -> Result<()> {
    let required = match dialect {
        Dialect::Gemini => body.get("generationConfig").is_some_and(|v| {
            v.get("responseMimeType")
                .and_then(Value::as_str)
                .is_some_and(|s| s != "text/plain")
                || v.get("responseSchema").is_some_and(|v| !v.is_null())
                || v.get("responseJsonSchema").is_some_and(|v| !v.is_null())
                || v.get("responseModalities").is_some_and(|v| match v {
                    Value::Null => false,
                    Value::Array(values) => values.iter().any(|v| v.as_str() != Some("TEXT")),
                    _ => true,
                })
        }),
        Dialect::Ollama => body.get("format").is_some_and(|v| !v.is_null() && v != ""),
        Dialect::Anthropic => body
            .get("output_config")
            .and_then(|v| v.get("format"))
            .is_some_and(|v| !v.is_null()),
        _ => false,
    };
    if required {
        Err(unavailable("output_transport_unsupported"))
    } else {
        Ok(())
    }
}

#[derive(Debug)]
pub struct Exclusion {
    pub provider_id: String,
    pub alias: String,
    pub reason: &'static str,
}

/// Read current declarations once, binding the exact provider/alias/target.
/// This is a per-admission snapshot, not a lock across a whole request lifetime.
pub async fn filter(
    pool: &SqlitePool,
    req: &ChatRequest,
    candidates: &mut Vec<Candidate>,
) -> Result<Vec<Exclusion>> {
    let required = Requirements::from_request(req)?;
    let declarations = if required.structured {
        list_provider_views(pool).await?
    } else {
        Vec::new()
    };
    let mut rejected = Vec::new();
    candidates.retain(|c| {
        let issue = required.wire_issue(req, c).or_else(|| {
            if !required.structured {
                return None;
            }
            let Some((_, views)) = declarations.iter().find(|(p, _)| p.id == c.provider.id) else {
                return Some("required_capability_unconfirmed");
            };
            let Some(view) = views.get(&c.model.alias) else {
                return Some("required_capability_unconfirmed");
            };
            let dialect = match c.provider.dialect {
                Dialect::OpenAI => "openai",
                Dialect::Responses => "responses",
                Dialect::Anthropic => "anthropic",
                Dialect::Gemini => "gemini",
                Dialect::Ollama => "ollama",
            };
            let owner = Owner {
                id: c.provider.id.clone(),
                dialect: dialect.into(),
                base_url: c.provider.base_url.clone(),
                runtime_id: c.provider.runtime_id.clone(),
                editable_revision: 0,
            };
            if c.provider
                .models
                .iter()
                .filter(|m| m.alias == c.model.alias)
                .count()
                != 1
                || model_binding(&owner, &c.model).ok().as_ref() != Some(&view.binding)
            {
                return Some("declaration_binding_stale");
            }
            if view.read_only
                || view.status != "declared"
                || view.fields.get(&Field::StructuredOutput).map(|v| v.state)
                    != Some(State::Supported)
            {
                return Some("required_capability_unconfirmed");
            }
            None
        });
        if let Some(reason) = issue {
            rejected.push(Exclusion {
                provider_id: c.provider.id.clone(),
                alias: c.model.alias.clone(),
                reason,
            });
            false
        } else {
            true
        }
    });
    Ok(rejected)
}

pub async fn enforce(
    pool: &SqlitePool,
    req: &ChatRequest,
    candidates: &mut Vec<Candidate>,
) -> Result<()> {
    let required = Requirements::from_request(req)?;
    let rejected = filter(pool, req, candidates).await?;
    if candidates.is_empty() && (!required.is_empty() || !rejected.is_empty()) {
        return Err(required.error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{Message, Provider};

    fn request() -> ChatRequest {
        ChatRequest {
            model: "owned-model".into(),
            messages: vec![Message::user("owned request")],
            temperature: Some(0.0),
            top_p: None,
            max_tokens: Some(0),
            stop: None,
            stream: false,
            tools: None,
            tool_choice: None,
            thinking: None,
            extra: Map::new(),
        }
    }

    #[test]
    fn plain_controls_and_native_output_rejections_keep_boundaries() {
        let mut req = request();
        req.extra.insert("parallel_tool_calls".into(), json!(true));
        req.extra.insert("modalities".into(), json!(["text"]));
        for format in [Value::Null, json!({"type":"text"})] {
            req.extra.insert("response_format".into(), format);
            let required = Requirements::from_request(&req).unwrap();
            assert!(required.is_empty());
            assert!(!required.needs_early_check(&[]));
        }
        for format in [json!({}), json!({"type":"json_schema"}), json!("json")] {
            req.extra.insert("response_format".into(), format);
            assert!(matches!(Requirements::from_request(&req),
                Err(GatewayError::CapabilityUnavailable { kind })
                    if kind == "structured_output_format_unsupported"));
        }
        req.extra.remove("response_format");
        req.extra.insert("modalities".into(), json!("audio"));
        assert!(Requirements::from_request(&req).is_err());
        for (dialect, ordinary, required) in [
            (
                Dialect::Anthropic,
                json!({"output_config":{"format":null}}),
                json!({"output_config":{"format":{"type":"json_schema"}}}),
            ),
            (
                Dialect::Gemini,
                json!({"generationConfig":{"responseMimeType":"text/plain","responseModalities":["TEXT"]}}),
                json!({"generationConfig":{"responseSchema":{"type":"OBJECT"}}}),
            ),
            (
                Dialect::Ollama,
                json!({"format":""}),
                json!({"format":"json"}),
            ),
        ] {
            assert!(reject_untranslated(&ordinary, dialect).is_ok());
            assert!(matches!(reject_untranslated(&required, dialect),
                Err(GatewayError::CapabilityUnavailable { kind })
                    if kind == "output_transport_unsupported"));
        }
    }

    #[test]
    fn required_output_wire_contract_rejects_audio_runtime_and_override_conflicts() {
        let provider: Provider = serde_json::from_value(json!({
            "id":"owned","name":"owned","dialect":"openai","base_url":"http://127.0.0.1:1/v1",
            "api_key_enc":"","enabled":true,"priority":0,"rpm_limit":0,"intelligence":50,
            "runtime_id":null,"created_at":"2026-10-20T00:00:00Z","updated_at":"2026-10-20T00:00:00Z",
            "models":[{"alias":"owned-model","upstream":"owned-physical","context_window":32768,
                "supports_tools":false,"supports_vision":false,"supports_audio":false,"supports_video":false,
                "supports_thinking":false,"supports_stream":true,"model_type":"chat"}]
        })).unwrap();
        let mut candidate = Candidate {
            model: provider.models[0].clone(),
            provider,
            requested_model: "owned-model".into(),
            exact_match: true,
            virtual_strategy: None,
        };
        let mut req = request();
        let format = json!({"type":"json_object"});
        req.extra.insert("response_format".into(), format.clone());
        let required = Requirements::from_request(&req).unwrap();
        assert_eq!(required.wire_issue(&req, &candidate), None);
        for (dialect, same, conflict) in [
            (
                Dialect::OpenAI,
                json!({"response_format":format}),
                json!({"response_format":{"type":"text"}}),
            ),
            (
                Dialect::Responses,
                json!({"text":{"format":format}}),
                json!({"text":{"format":{"type":"text"}}}),
            ),
        ] {
            candidate.provider.dialect = dialect;
            for (extra, issue) in [
                (same, None),
                (conflict, Some("required_output_override_conflict")),
            ] {
                candidate.model.overrides =
                    Some(serde_json::from_value(json!({"extra_body":extra})).unwrap());
                assert_eq!(required.wire_issue(&req, &candidate), issue);
            }
        }
        candidate.model.overrides = None;
        for dialect in [Dialect::Anthropic, Dialect::Gemini, Dialect::Ollama] {
            candidate.provider.dialect = dialect;
            assert_eq!(
                required.wire_issue(&req, &candidate),
                Some("output_transport_unsupported")
            );
        }
        candidate.provider.dialect = Dialect::OpenAI;
        candidate.provider.runtime_id = Some("owned-unresolved-runtime".into());
        assert_eq!(
            required.wire_issue(&req, &candidate),
            Some("output_transport_unsupported")
        );
        candidate.provider.runtime_id = None;
        let plain = request();
        let no_requirement = Requirements::from_request(&plain).unwrap();
        assert_eq!(no_requirement.wire_issue(&plain, &candidate), None);
        for modalities in [json!(["audio"]), json!({"audio":true})] {
            candidate.model.overrides = Some(
                serde_json::from_value(json!({"extra_body":{"modalities":modalities}})).unwrap(),
            );
            assert_eq!(
                no_requirement.wire_issue(&plain, &candidate),
                Some("output_transport_unsupported")
            );
        }
    }
}
