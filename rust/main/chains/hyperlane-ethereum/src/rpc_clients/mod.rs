use ethers::providers::HttpClientError;
use tracing::{error, info, trace, warn};

pub use self::{dynamic_tag_quorum::*, fallback::*, provider::*, retrying::*, trait_builder::*};
pub use error::decode_revert_reason;
pub use http::StatusAwareHttp;

mod dynamic_tag_quorum;
mod error;
mod fallback;
mod http;
mod provider;
mod rate_limit;
mod retrying;
mod trait_builder;

enum CategorizedResponse<R> {
    IsOk(R),
    /// An error that is (probably) not our fault
    RetryableErr(HttpClientError),
    /// retryable error, but caller should backoff
    RateLimitErr(HttpClientError),
    /// An error that will (probably) keep happening no matter how many times we
    /// retry
    NonRetryableErr(HttpClientError),
}

/// Gas estimation is not retried when the call itself fails: another endpoint
/// would execute it against the same state and fail the same way. An endpoint's
/// own error (an empty balance, an outage) is retried on the next endpoint.
const METHODS_TO_NOT_RETRY_ON_EXECUTION_ERROR: &[&str] = &["eth_estimateGas"];
const METHOD_TO_NOT_RETRY_WHEN_NOT_SUPPORTED: &[&str] = &["eth_feeHistory"];
const METHODS_TO_NOT_RETRY_ON_REVERT: &[&str] =
    &["eth_call", "eth_sendTransaction", "eth_sendRawTransaction"];
const METHODS_TO_NOT_RETRY_ON_NONCE_ERROR: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_ALREADY_KNOWN: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_UNDERPRICED: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_INSUFFICIENT_FUNDS: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];

/// Figure out how best to handle a response from an HTTP client.
///
/// Caller is responsible for adding a log span with additional context.
fn categorize_client_response<R>(
    provider_host: &str,
    method: &str,
    resp: Result<R, HttpClientError>,
) -> CategorizedResponse<R> {
    use CategorizedResponse::*;
    use HttpClientError::*;
    match resp {
        Err(error) if rate_limit::is_rate_limited(&error) => {
            info!(provider_host, "RPC endpoint returned a rate limit response");
            RateLimitErr(error)
        }
        Ok(res) => {
            trace!(provider_host, "Received Ok response from http client");
            IsOk(res)
        }
        Err(ReqwestError(e)) => {
            warn!(provider_host, error=%e, "ReqwestError in http provider");
            RetryableErr(ReqwestError(e))
        }
        Err(SerdeJson { err, text }) => {
            warn!(provider_host, error=%err, text, "SerdeJson error in http provider");
            RetryableErr(SerdeJson { err, text })
        }

        Err(JsonRpcError(e)) => {
            let msg = e.message.to_ascii_lowercase().replace('_', " ");
            if (METHODS_TO_NOT_RETRY_ON_EXECUTION_ERROR.contains(&method)
                && is_execution_error(e.code, &msg))
                || (METHOD_TO_NOT_RETRY_WHEN_NOT_SUPPORTED.contains(&method)
                    && (msg.contains("support")
                        || msg.contains("invalid type")
                        || msg.contains("does not exist")
                        || msg.contains("not available")))
                || (METHODS_TO_NOT_RETRY_ON_REVERT.contains(&method) && msg.contains("revert"))
                || (METHODS_TO_NOT_RETRY_ON_ALREADY_KNOWN.contains(&method)
                    && msg.contains("known"))
                || (METHODS_TO_NOT_RETRY_ON_NONCE_ERROR.contains(&method) && msg.contains("nonce"))
                || (METHODS_TO_NOT_RETRY_ON_UNDERPRICED.contains(&method)
                    && msg.contains("underpriced"))
                || (METHODS_TO_NOT_RETRY_ON_INSUFFICIENT_FUNDS.contains(&method)
                    && (msg.contains("insufficient funds") || msg.contains("insufficient balance")))
            {
                // We don't want to retry errors that are probably not going to work if we keep
                // retrying them or that indicate an error in higher-order logic and not
                // transient provider (connection or other) errors.
                error!(provider_host, error=%e, "Non-retryable JsonRpcError in http provider");
                NonRetryableErr(JsonRpcError(e))
            } else {
                // the assumption is this is not a "provider error" but rather an invalid
                // request, e.g. nonce too low, not enough gas, ...
                warn!(provider_host, error=%e, "Retryable JsonRpcError in http provider");
                RetryableErr(JsonRpcError(e))
            }
        }
    }
}

/// Whether a JSON-RPC error reports the call's own execution failing, as nodes
/// word it (`msg` lowercased), rather than the endpoint failing to serve it.
fn is_execution_error(code: i64, msg: &str) -> bool {
    code == 3
        || [
            "revert",
            "gas required exceeds",
            "out of gas",
            "insufficient funds",
            "invalid opcode",
            "always failing transaction",
        ]
        .iter()
        .any(|needle| msg.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json_rpc_error(code: i64, message: &str) -> Result<(), HttpClientError> {
        Err(HttpClientError::JsonRpcError(
            serde_json::from_value(serde_json::json!({ "code": code, "message": message }))
                .expect("valid JSON-RPC error"),
        ))
    }

    /// `None` for a category other than these two.
    fn is_retryable(method: &str, code: i64, message: &str) -> Option<bool> {
        match categorize_client_response("test", method, json_rpc_error(code, message)) {
            CategorizedResponse::RetryableErr(_) => Some(true),
            CategorizedResponse::NonRetryableErr(_) => Some(false),
            _ => None,
        }
    }

    #[test]
    fn gas_estimation_moves_past_an_endpoint_error() {
        for (code, message) in [
            (10, "User balance exceeded"),
            (-32603, "internal error"),
            (-32000, "header not found"),
            (-32000, "execution timeout"),
        ] {
            assert_eq!(
                is_retryable("eth_estimateGas", code, message),
                Some(true),
                "{message}"
            );
        }
    }

    #[test]
    fn gas_estimation_stops_at_an_execution_error() {
        for (code, message) in [
            (3, "execution reverted"),
            (
                -32000,
                "execution reverted: ERC20: transfer amount exceeds balance",
            ),
            (-32000, "gas required exceeds allowance (30000000)"),
            (-32000, "insufficient funds for gas * price + value"),
            (-32015, "VM execution error: out of gas"),
            (-32000, "invalid opcode: INVALID"),
        ] {
            assert_eq!(
                is_retryable("eth_estimateGas", code, message),
                Some(false),
                "{message}"
            );
        }
    }
}
