//! MilierX desktop terminal tools. Authorization is rechecked by the desktop;
//! this module never opens a host or handles connection credentials.
use serde::{Deserialize, Serialize};

pub const TOOL_NAMES: [&str; 4] =
    ["milierx_terminal_list", "milierx_terminal_read", "milierx_terminal_send", "milierx_sftp_list"];

pub fn is_remote_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

#[derive(Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(extend("properties" = {}))]
pub struct ListRequest {}

#[derive(Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReadRequest {
    pub session_id: String,
    /// Opaque cursor returned by the previous terminal_read. Omit for the output since the MCP grant.
    pub after_seq: Option<u64>,
    /// Return at most this many characters (1-65536; default 16384).
    pub max_chars: Option<usize>,
}

#[derive(Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SendRequest {
    pub session_id: String,
    /// One visible command line; the desktop asks before sending it to the existing terminal.
    pub command: String,
}

#[derive(Debug, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SftpListRequest {
    pub session_id: String,
    /// Remote directory, defaults to '.'; at most 500 entries are returned.
    pub path: Option<String>,
}

pub fn validate_session_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id).map(|_| ()).map_err(|_| "Invalid terminal session id".to_string())
}

pub fn validate_command(command: &str) -> Result<(), String> {
    if command.trim().is_empty()
        || command.len() > 8192
        || command.chars().any(|ch| ch.is_control() || matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return Err("Use one nonempty command line, at most 8192 bytes, without control characters.".into());
    }
    Ok(())
}

/// Keep command lines and terminal output out of the database's persistent MCP history.
pub fn history_request(arguments: &serde_json::Value) -> String {
    serde_json::json!({"session_id":arguments.get("session_id"),"content":"Terminal commands and output omitted"})
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn input_requires_a_visible_bounded_command_line() {
        assert!(validate_command("whoami").is_ok());
        assert!(validate_command("echo 中文🙂").is_ok());
        for command in ["", "  ", "echo ok\nrm file", "echo\r", "\u{1b}[2J", "echo\0secret"] {
            assert!(validate_command(command).is_err());
        }
        assert!(validate_command(&"x".repeat(8193)).is_err());
    }
    #[test]
    fn only_exact_tools_and_session_ids_are_recognized() {
        for tool in TOOL_NAMES {
            assert!(is_remote_tool(tool));
        }
        assert!(!is_remote_tool("milierx_terminal_write"));
        assert!(validate_session_id("../../secret").is_err());
        assert!(validate_session_id("c8e062de-08a3-4f48-bb80-174ce4d76c8c").is_ok());
    }
    #[test]
    fn request_history_does_not_persist_command_or_unrecognized_fields() {
        let history =
            history_request(&serde_json::json!({"session_id":"one","command":"echo SECRET","password":"PASSWORD"}));
        assert!(!history.contains("SECRET"));
        assert!(!history.contains("PASSWORD"));
        assert!(history.contains("one"));
    }
    #[test]
    fn requests_reject_credential_fields() {
        assert!(serde_json::from_value::<SendRequest>(
            serde_json::json!({"session_id":"one","command":"whoami","password":"secret"})
        )
        .is_err());
    }
}
