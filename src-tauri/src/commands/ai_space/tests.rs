use super::*;
use serde_json::json;
#[test]
fn invalid_names_and_secrets_never_reach_the_document_store() {
    let temp = tempfile::tempdir().unwrap();
    let doc = |id: &str, value: Value| Document {
        id: id.into(),
        kind: "session".into(),
        updated_at: 123,
        data: value,
        deleted: false,
    };
    for id in ["", ":", "../victim", "kb-mine", "folder\\escape"] {
        assert!(save_docs(temp.path(), LOCAL, vec![doc(id, json!({}))]).is_err());
    }
    for key in ["password", "token", "apiKey", "api_key", "Authorization", "private-key"] {
        assert!(save_docs(temp.path(), LOCAL, vec![doc("abc", json!({"rows":[{(key):"do not save"}]}))]).is_err());
    }
    assert!(load_docs(temp.path(), true).unwrap().is_empty());
    assert!(directory(temp.path(), &account::Session::default(), "../escape").is_err());
    assert!(directory(temp.path(), &account::Session::default(), "user-other").is_err());
}

#[test]
fn local_is_separate_and_documents_are_replaced_atomically() {
    let temp = tempfile::tempdir().unwrap();
    let root = directory(temp.path(), &account::Session::default(), LOCAL).unwrap();
    let mut a = Document {
        id: "session-case".into(),
        kind: "session".into(),
        updated_at: 123,
        data: json!({"title":"初稿"}),
        deleted: false,
    };
    let mut b = a.clone();
    b.id = "session-CASE".into();
    save_docs(&root, LOCAL, vec![a.clone(), b]).unwrap();
    assert_eq!(load_docs(&root, false).unwrap().len(), 2);
    assert!(!root.join("queue.json").exists());
    a.updated_at = 122;
    assert!(save_docs(&root, LOCAL, vec![a.clone()]).is_err());
    a.updated_at = 124;
    a.deleted = true;
    save_docs(&root, LOCAL, vec![a]).unwrap();
    assert_eq!(load_docs(&root, false).unwrap().len(), 1);
    assert!(load_docs(&root, true).unwrap().iter().find(|v| v.deleted).unwrap().data.is_null());
}
