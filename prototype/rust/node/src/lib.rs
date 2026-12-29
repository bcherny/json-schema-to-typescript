//! `compile(json, name, customName?)` for JavaScript, as a native addon
use jstt::{core::*, Opts};
use napi::{Env, JsFunction, JsString, Ref, Result};
use napi_derive::napi;

#[napi]
pub fn compile(env: Env, text: String, name: String, custom_name: Option<JsFunction>) -> Result<String> {
    let mut opts = Opts::default();
    if let Some(function) = custom_name {
        // (kept for as long as the options are)
        let function: Ref<()> = env.create_reference(function)?;
        opts.custom_name = Some(Box::new(move |heap: &Heap, schema, key| {
            let function: JsFunction = env.get_reference_value(&function).ok()?;
            // A schema that was dereferenced can contain itself, so only what is not a schema is passed on: `$id`, `title`…
            let own: Vec<String> = heap
                .entries(schema)
                .into_iter()
                .filter(|(_, value)| !matches!(value, V::Ref(_)))
                .map(|(key, value)| format!("{}:{}", jstt::json::quote(&s(key)), jstt::json::stringify(heap, &value)))
                .collect();
            let schema = env.create_string(&format!("{{{}}}", own.join(","))).ok()?.into_unknown();
            let key = match key {
                Some(key) => env.create_string(key).ok()?.into_unknown(),
                None => env.get_undefined().ok()?.into_unknown(),
            };
            let name: JsString = function.call(None, &[schema, key]).ok()?.try_into().ok()?;
            Some(st(name.into_utf8().ok()?.as_str().ok()?))
        }));
    }
    jstt::compile(&text, &name, "", false, opts).map_err(napi::Error::from_reason)
}
