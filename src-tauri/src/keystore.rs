use crate::error::CommandError;

use crate::providers::SecretStore;

pub const SERVICE: &str = "animation-workbench";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoredKey {
    Present(String),
    Missing,
    Unavailable,
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn resolve_api_key(stored: &StoredKey, env_value: Option<&str>) -> Option<String> {
    if let StoredKey::Present(value) = stored {
        if let Some(trimmed) = nonempty(value) {
            return Some(trimmed);
        }
    }
    env_value.and_then(nonempty)
}

fn nonempty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn classify_password(result: Result<String, keyring::Error>) -> StoredKey {
    match result {
        Ok(value) => StoredKey::Present(value),
        Err(error) if is_missing(&error) => StoredKey::Missing,
        Err(_) => StoredKey::Unavailable,
    }
}

fn is_missing(error: &keyring::Error) -> bool {
    matches!(error, keyring::Error::NoEntry)
}

pub fn read_account(account: &str) -> StoredKey {
    let entry = match keyring::Entry::new(SERVICE, account) {
        Ok(entry) => entry,
        Err(_) => return StoredKey::Unavailable,
    };
    classify_password(entry.get_password())
}

pub fn write_account(account: &str, secret: &str) -> Result<(), CommandError> {
    let Some(trimmed) = nonempty(secret) else {
        return Err(CommandError::new("需要密钥", "bad_request"));
    };
    let entry = keyring::Entry::new(SERVICE, account)
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    entry
        .set_password(&trimmed)
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))
}

pub fn delete_account(account: &str) -> Result<(), CommandError> {
    let entry = keyring::Entry::new(SERVICE, account)
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(error) if is_missing(&error) => Ok(()),
        Err(_) => Err(CommandError::new("钥匙串不可用", "keyring")),
    }
}

pub struct KeyringStore;

impl SecretStore for KeyringStore {
    fn get(&self, account: &str) -> Result<Option<String>, ()> {
        match read_account(account) {
            StoredKey::Present(value) => Ok(nonempty(&value)),
            StoredKey::Missing => Ok(None),
            StoredKey::Unavailable => Err(()),
        }
    }

    fn put(&self, account: &str, secret: &str) -> Result<(), ()> {
        write_account(account, secret).map_err(|_| ())
    }

    fn remove(&self, account: &str) -> Result<(), ()> {
        delete_account(account).map_err(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_api_key, StoredKey};

    #[test]
    fn stored_key_wins_over_env() {
        let stored = StoredKey::Present("  from-keyring  ".to_string());
        assert_eq!(
            resolve_api_key(&stored, Some("from-env")).as_deref(),
            Some("from-keyring")
        );
    }

    #[test]
    fn missing_or_unavailable_falls_back_to_env() {
        assert_eq!(
            resolve_api_key(&StoredKey::Missing, Some(" from-env ")).as_deref(),
            Some("from-env")
        );
        assert_eq!(
            resolve_api_key(&StoredKey::Unavailable, Some("from-env")).as_deref(),
            Some("from-env")
        );
    }

    #[test]
    fn blank_store_and_blank_env_mean_unconfigured() {
        assert_eq!(
            resolve_api_key(&StoredKey::Present("  ".to_string()), Some("  ")),
            None
        );
        assert_eq!(resolve_api_key(&StoredKey::Missing, None), None);
        assert_eq!(resolve_api_key(&StoredKey::Unavailable, Some("")), None);
    }
}
