//! An abandoned MCP request must win over an approval becoming ready at the
//! same instant, before the operation future can send terminal input.
use std::future::Future;

pub async fn until_disconnected<T>(
    disconnected: impl Future<Output = ()>,
    operation: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = disconnected => Err("MCP request disconnected".into()),
        result = operation => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn disconnection_wins_before_polling_an_already_approved_command() {
        let sent = AtomicBool::new(false);
        let result = until_disconnected(std::future::ready(()), async {
            sent.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await;
        assert_eq!(result.unwrap_err(), "MCP request disconnected");
        assert!(!sent.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_live_request_may_finish_its_approved_operation() {
        assert_eq!(until_disconnected(std::future::pending(), async { Ok(42) }).await.unwrap(), 42);
    }
}
