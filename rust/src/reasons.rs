//! Why a request was refused or failed, as data instead of prose.
//!
//! The gateway core does not know which language the user reads. Every outcome it reports is a
//! `Reason`: a stable code, the values that fill it in, and one English sentence. The English is
//! what the AI and the command line read; the desktop interface looks the code up in its own
//! catalogue to show the user's language, and falls back to the English when it has none.
//! Keeping code, parameters and English in one declaration is what stops the three from drifting.
use serde_json::{Map, Value};

/// One reported outcome. `message` is always the English rendering of `code` and `params`.
#[derive(Debug, Clone, PartialEq)]
pub struct Reason {
    pub code: &'static str,
    pub params: Map<String, Value>,
    pub message: String,
}
impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Reason {}
/// How a reason travels inside a successful result (a warning, a per-item error): the code and
/// values for the interface to translate, and the English sentence for everything else.
impl serde::Serialize for Reason {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut out = serializer.serialize_struct("Reason", 3)?;
        out.serialize_field("code", self.code)?;
        out.serialize_field("params", &self.params)?;
        out.serialize_field("message", &self.message)?;
        out.end()
    }
}

/// The reason carried by an error, if the failing site reported one. Errors from drivers and the
/// operating system have none and are passed on as text.
pub fn of(error: &anyhow::Error) -> Option<&Reason> {
    error.chain().find_map(|cause| cause.downcast_ref())
}

/// The reason to report for any error: the one it carries, or its text passed on as a value when
/// it came from a driver, a library or the operating system and is not ours to translate.
pub fn from_error(error: &anyhow::Error) -> Reason {
    of(error)
        .cloned()
        .unwrap_or_else(|| remote_failure(format!("{error:#}")))
}

/// One catalogue line, exported so the interface can prove it has a translation for every code
/// and that the translation only uses parameters the gateway actually sends.
pub struct Entry {
    pub code: &'static str,
    pub params: &'static [&'static str],
    pub template: &'static str,
}

/// Values a reason can carry. References become text so call sites can pass whatever they hold
/// (`&str`, `&String`, a parser error); numbers and lists stay structured because a translation
/// may need to count or join them in its own way.
pub trait IntoParam {
    fn into_param(self) -> Value;
}
impl<T: std::fmt::Display + ?Sized> IntoParam for &T {
    fn into_param(self) -> Value {
        Value::String(self.to_string())
    }
}
impl IntoParam for String {
    fn into_param(self) -> Value {
        Value::String(self)
    }
}
impl IntoParam for Vec<String> {
    fn into_param(self) -> Value {
        Value::Array(self.into_iter().map(Value::String).collect())
    }
}
macro_rules! number_params {
    ($($t:ty),*) => {$(
        impl IntoParam for $t {
            fn into_param(self) -> Value {
                Value::from(self)
            }
        }
    )*};
}
number_params!(usize, u16, u32, u64, i32, i64);

/// How a parameter reads inside the English sentence: text without JSON quotes, lists joined.
const LIST_SEPARATOR: &str = ", ";
fn plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .map(plain)
            .collect::<Vec<_>>()
            .join(LIST_SEPARATOR),
        other => other.to_string(),
    }
}

/// Declares the catalogue. Each line becomes a constructor whose arguments are exactly the
/// parameters the sentence uses: `format!` refuses a template that names an undeclared
/// parameter or leaves a declared one unused, so a mismatch does not compile.
macro_rules! reasons {
    ($( $(#[$doc:meta])* $code:ident ( $($param:ident),* ) => $template:literal; )*) => {
        $(
            $(#[$doc])*
            pub fn $code($($param: impl IntoParam),*) -> Reason {
                $( let $param = $param.into_param(); )*
                let message = format!($template, $($param = plain(&$param)),*);
                #[allow(unused_mut)]
                let mut params = Map::new();
                $( params.insert(stringify!($param).to_string(), $param); )*
                Reason { code: stringify!($code), params, message }
            }
        )*
        pub const CATALOG: &[Entry] = &[
            $( Entry { code: stringify!($code), params: &[$(stringify!($param)),*], template: $template }, )*
        ];
    };
}

include!("reasons/catalog.rs");

#[cfg(test)]
mod tests {
    use super::*;
    const EXPORTED_CATALOG: &str = "app/src/lib/reasons/catalog.json";

    #[test]
    fn a_reason_carries_its_code_parameters_and_english() {
        let reason = command_not_allowed("rm");
        assert_eq!(reason.code, "command_not_allowed");
        assert_eq!(reason.params["command"], "rm");
        assert!(reason.message.contains("rm"));
    }

    #[test]
    fn a_reason_survives_being_wrapped_as_an_error() {
        let error = anyhow::Error::from(multiple_statements()).context("while checking");
        assert_eq!(of(&error).map(|r| r.code), Some("multiple_statements"));
        assert!(of(&anyhow::anyhow!("driver said no")).is_none());
    }

    /// The interface keeps a copy of the catalogue to check its translations against. The copy is
    /// a file in the repository so that the interface tests need no Rust toolchain; this test
    /// fails when the two differ. Set `WARDEN_WRITE_CATALOG=1` to rewrite the copy.
    #[test]
    fn the_exported_catalogue_is_current() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(EXPORTED_CATALOG);
        let entries: Vec<_> = CATALOG
            .iter()
            .map(|entry| {
                serde_json::json!({"code":entry.code,"params":entry.params,"template":entry.template})
            })
            .collect();
        let current = serde_json::to_string_pretty(&entries).unwrap() + "\n";
        if std::env::var_os("WARDEN_WRITE_CATALOG").is_some() {
            std::fs::write(&path, &current).unwrap();
        }
        // Git on Windows may check the file out with CRLF line endings; that is not a difference
        // in content.
        let exported = std::fs::read_to_string(&path)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        assert!(
            exported == current,
            "{EXPORTED_CATALOG} is out of date; run the tests once with WARDEN_WRITE_CATALOG=1"
        );
    }

    #[test]
    fn codes_are_unique() {
        let mut codes: Vec<_> = CATALOG.iter().map(|entry| entry.code).collect();
        codes.sort_unstable();
        let total = codes.len();
        codes.dedup();
        assert_eq!(codes.len(), total);
    }
}
