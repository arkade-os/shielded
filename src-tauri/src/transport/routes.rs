use super::policy::CheckedRequest;
use sha2::{Digest, Sha256};

pub const POOL: &str = "shielded.mutinynet.arkade.sh";
const ARK: &str = "mutinynet.arkade.sh";
const EXECUTOR: &str = "executor.mutinynet.arkade.sh";
const ESPLORA: &str = "mempool.mutinynet.arkade.sh";

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn number(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}
fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}
fn script(value: &str) -> bool {
    !value.is_empty() && value.len() % 2 == 0 && hex(value, value.len())
}
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn query_allowed(checked: &CheckedRequest, names: &[&str]) -> bool {
    let mut seen = std::collections::HashSet::new();
    checked
        .url
        .query_pairs()
        .all(|(name, _)| names.contains(&name.as_ref()) && seen.insert(name.into_owned()))
}
fn object(checked: &CheckedRequest) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    serde_json::from_slice::<serde_json::Value>(&checked.body)
        .map_err(|_| "private route requires JSON object")?
        .as_object()
        .cloned()
        .ok_or_else(|| "private route requires JSON object".into())
}

pub fn binding(
    purpose: &str,
    checked: &CheckedRequest,
    subscription: Option<&str>,
) -> Result<String, String> {
    let host = checked.url.host_str().ok_or("missing private route host")?;
    let path = checked.url.path();
    if path.contains('%') || path.contains('\\') || path.contains("//") {
        return Err("encoded private route is not approved".into());
    }
    let parts: Vec<_> = path.trim_start_matches('/').split('/').collect();
    let get = checked.method == hyper::Method::GET;
    let post = checked.method == hyper::Method::POST;
    let denied = || Err("private scope does not permit this route or item".into());
    if purpose == "update" {
        if get && checked.body.is_empty() {
            super::update::initial_url(checked.url.as_str())?;
            return Ok(checked.url.as_str().into());
        }
        return denied();
    }
    if ["lnurl", "swap", "discovery"].contains(&purpose) {
        if [POOL, ARK, ESPLORA, EXECUTOR].contains(&host) {
            return denied();
        }
        return Ok(format!(
            "dynamic|{}",
            checked.url.origin().ascii_serialization()
        ));
    }
    if host == EXECUTOR && checked.url.query().is_none() {
        if get && purpose == "public" && path == "/v1/info" {
            return Ok(path.into());
        }
        if post && purpose == "ark" && path == "/v1/delegation" {
            return Ok(format!("{path}|{}", digest(&checked.body)));
        }
        return denied();
    }
    if host == POOL
        && purpose == "release"
        && get
        && path == "/api/native/releases"
        && checked.url.query().is_none()
    {
        return Ok(path.into());
    }
    if host == POOL && parts.starts_with(&["api", "rollup"]) {
        let suffix = &parts[2..];
        if !query_allowed(
            checked,
            if purpose == "pool-sync" && matches!(suffix, ["batches"]) {
                &["from", "limit"]
            } else if purpose == "assets" {
                &["v"]
            } else if purpose == "pool-operation" && get && matches!(suffix, ["spends", _]) {
                &["wait"]
            } else {
                &[]
            },
        ) {
            return denied();
        }
        match (purpose, suffix) {
            ("public", ["status" | "assets" | "archives" | "times"]) if get => {
                return Ok(path.into());
            }
            ("pool-sync", ["batches" | "status" | "archives" | "times"]) if get => {
                return Ok("pool-sync".into());
            }
            ("pool-sync", ["checkpoints", epoch, batch])
                if get && number(epoch) && number(batch) =>
            {
                return Ok("pool-sync".into());
            }
            ("assets", ["proving", file])
                if get
                    && [
                        "epoch-spend.wasm",
                        "epoch-spend.zkey",
                        "epoch-join.wasm",
                        "epoch-join.zkey",
                    ]
                    .contains(file) =>
            {
                if checked.url.query_pairs().any(|(_, value)| !hex(&value, 64)) {
                    return denied();
                }
                return Ok("proving".into());
            }
            ("pool-operation", ["spends"]) if post => {
                let body = object(checked)?;
                let id = body
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|id| hex(id, 32))
                    .ok_or("private spend requires durable identifier")?;
                return Ok(format!("spend|{id}"));
            }
            ("pool-operation", ["spends", id]) if get && hex(id, 32) => {
                // A read may ask the pool to hold it; the key is the spend either way.
                if checked
                    .url
                    .query_pairs()
                    .any(|(_, value)| value.len() > 2 || !number(&value))
                {
                    return denied();
                }
                return Ok(format!("spend|{id}"));
            }
            ("pool-operation", ["spends", id, "sign"]) if post && hex(id, 32) => {
                return Ok(format!("spend|{id}"));
            }
            ("pool-operation", ["assets"]) if post => {
                return Ok(format!("asset|{}", digest(&checked.body)));
            }
            _ => return denied(),
        }
    }
    if host == ARK {
        if purpose == "public" && get && path == "/v1/info" && query_allowed(checked, &[]) {
            return Ok(path.into());
        }
        if purpose == "indexer" && parts.starts_with(&["v1", "indexer"]) {
            let suffix = &parts[2..];
            match suffix {
                ["virtualTxs" | "utxos"] if get => {
                    let tx = suffix[0] == "virtualTxs";
                    let key = if tx { "txids" } else { "outpoints" };
                    if !query_allowed(checked, &[key, "page.index", "page.size"]) {
                        return denied();
                    }
                    let mut item = None;
                    for (name, value) in checked.url.query_pairs() {
                        if name == key {
                            item = Some(value);
                        } else if !number(&value) {
                            return denied();
                        }
                    }
                    let Some(value) = item else { return denied() };
                    if tx && hex(&value, 64) {
                        return Ok(format!("/v1/indexer/virtualTx/{value}"));
                    }
                    if !tx
                        && value.split_once(':').is_some_and(|(txid, vout)| {
                            hex(txid, 64) && number(vout) && vout.parse::<u32>().is_ok()
                        })
                    {
                        return Ok(format!("utxo|{value}"));
                    }
                    return denied();
                }
                ["vtxos"] if get => {
                    let pairs: Vec<_> = checked.url.query_pairs().collect();
                    if pairs.iter().any(|(name, _)| {
                        ![
                            "scripts",
                            "outpoints",
                            "spendableOnly",
                            "spentOnly",
                            "recoverableOnly",
                            "pendingOnly",
                            "renewableOnly",
                            "after",
                            "before",
                            "page.index",
                            "page.size",
                        ]
                        .contains(&name.as_ref())
                    }) {
                        return denied();
                    }
                    let mut seen = std::collections::HashSet::new();
                    if pairs.iter().any(|(name, _)| !seen.insert(name.as_ref())) {
                        return denied();
                    }
                    let items: Vec<_> = pairs
                        .iter()
                        .filter(|(name, _)| name == "scripts" || name == "outpoints")
                        .collect();
                    if items.len() != 1 {
                        return denied();
                    }
                    let (kind, value) = items[0];
                    let valid = if kind == "scripts" {
                        script(value)
                    } else {
                        value.split_once(':').is_some_and(|(txid, vout)| {
                            hex(txid, 64) && vout.parse::<u32>().is_ok()
                        })
                    };
                    if !valid {
                        return denied();
                    }
                    return Ok(format!("{kind}|{value}"));
                }
                ["script", "subscribe"] if post && query_allowed(checked, &[]) => {
                    let body = object(checked)?;
                    if body.keys().any(|key| key != "scripts") {
                        return denied();
                    }
                    let scripts = body
                        .get("scripts")
                        .and_then(|v| v.as_array())
                        .ok_or("private subscription requires one script")?;
                    if scripts.len() != 1 {
                        return denied();
                    }
                    let script_value = scripts[0]
                        .as_str()
                        .filter(|value| script(value))
                        .ok_or("invalid private subscription script")?;
                    return Ok(format!("scripts|{script_value}"));
                }
                ["script", "subscription", id]
                    if get
                        && Some(*id) == subscription
                        && identifier(id)
                        && query_allowed(checked, &[]) =>
                {
                    return Ok("subscription".into());
                }
                ["script", "unsubscribe"] if post && query_allowed(checked, &[]) => {
                    let body = object(checked)?;
                    if body
                        .keys()
                        .any(|key| !["scripts", "subscriptionId"].contains(&key.as_str()))
                        || body.get("subscriptionId").and_then(|v| v.as_str()) != subscription
                        || subscription.is_none()
                    {
                        return denied();
                    }
                    if let Some(scripts) = body.get("scripts") {
                        let scripts = scripts
                            .as_array()
                            .ok_or("invalid private unsubscribe scripts")?;
                        if scripts.len() != 1 || !scripts[0].as_str().is_some_and(script) {
                            return denied();
                        }
                        return Ok(format!(
                            "scripts|{}",
                            scripts[0]
                                .as_str()
                                .ok_or("invalid private unsubscribe script")?
                        ));
                    }
                    return Ok("subscription".into());
                }
                ["virtualTx", txid] if get && hex(txid, 64) => return Ok(path.into()),
                ["batch", txid, index, "tree" | "sweepTxs"]
                    if get && hex(txid, 64) && number(index) =>
                {
                    return Ok(path.into());
                }
                ["batch", txid, index, "tree", "leaves"]
                    if get && hex(txid, 64) && number(index) =>
                {
                    return Ok(path.into());
                }
                ["commitmentTx", txid] | ["commitmentTx", txid, "connectors" | "forfeitTxs"]
                    if get && hex(txid, 64) =>
                {
                    return Ok(path.into());
                }
                ["vtxo", txid, index, "chain"] if get && hex(txid, 64) && number(index) => {
                    return Ok(path.into());
                }
                ["asset", asset] if get && identifier(asset) => return Ok(path.into()),
                _ => return denied(),
            }
        }
        if purpose == "ark" {
            if get
                && path == "/v1/batch/events"
                && checked.url.query_pairs().all(|(name, _)| name == "topics")
            {
                return Ok(format!("events|{}", checked.url.query().unwrap_or("")));
            }
            if post
                && query_allowed(checked, &[])
                && [
                    "/v1/tx/submit",
                    "/v1/tx/finalize",
                    "/v1/tx/pending",
                    "/v1/tx/onchain/cosign",
                    "/v1/batch/registerIntent",
                    "/v1/batch/deleteIntent",
                    "/v1/batch/ack",
                    "/v1/batch/tree/submitNonces",
                    "/v1/batch/tree/submitSignatures",
                    "/v1/batch/submitForfeitTxs",
                ]
                .contains(&path)
            {
                return Ok(format!("{path}|{}", digest(&checked.body)));
            }
        }
    }
    if host == ESPLORA && parts.first() == Some(&"api") {
        if !query_allowed(checked, &[]) {
            return denied();
        }
        let suffix = &parts[1..];
        if purpose == "public"
            && get
            && [
                "/api/fee-estimates",
                "/api/v1/fees/recommended",
                "/api/blocks",
                "/api/v1/blocks",
            ]
            .contains(&path)
        {
            return Ok(path.into());
        }
        if purpose == "esplora" {
            match suffix {
                ["address", address] | ["address", address, "utxo" | "txs"]
                    if get && identifier(address) =>
                {
                    return Ok(format!("address|{address}"));
                }
                ["tx", txid] | ["tx", txid, "hex" | "status" | "outspends"]
                    if get && hex(txid, 64) =>
                {
                    return Ok(format!("tx|{txid}"));
                }
                ["tx", txid, "outspend", index] if get && hex(txid, 64) && number(index) => {
                    return Ok(format!("tx|{txid}"));
                }
                ["tx"] | ["txs", "package"] if post => {
                    return Ok(format!("broadcast|{}", digest(&checked.body)));
                }
                _ => return denied(),
            }
        }
    }
    denied()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{NativeRequest, policy::check_request};
    use base64::{Engine, engine::general_purpose::STANDARD};

    fn checked(url: &str, body: Option<&str>) -> CheckedRequest {
        check_request(
            &NativeRequest {
                generation: 1,
                request_id: "test".into(),
                scope: "scope".into(),
                url: url.into(),
                method: if body.is_some() { "POST" } else { "GET" }.into(),
                headers: vec![],
                body_base64: body.map(|body| STANDARD.encode(body)),
            },
            false,
        )
        .unwrap()
    }

    #[test]
    fn executor_watches_are_bound_to_one_registration() {
        let cosign = format!("https://{ARK}/v1/tx/onchain/cosign");
        let sign = |body| binding("ark", &checked(&cosign, Some(body)), None).unwrap();
        assert_ne!(sign("one"), sign("two"));
        assert!(binding("ark", &checked(&cosign, None), None).is_err());
        let info = format!("https://{EXECUTOR}/v1/info");
        let register = format!("https://{EXECUTOR}/v1/delegation");
        let call = |body| binding("ark", &checked(&register, Some(body)), None).unwrap();
        assert_ne!(
            call(r#"{"variables":["a"]}"#),
            call(r#"{"variables":["b"]}"#)
        );
        assert!(binding("public", &checked(&info, None), None).is_ok());
        assert!(binding("ark", &checked(&register, None), None).is_err());
        for purpose in ["lnurl", "discovery", "swap", "public"] {
            assert!(binding(purpose, &checked(&register, Some("{}")), None).is_err());
        }
        let query = format!("{register}?address=abc");
        assert!(binding("ark", &checked(&query, Some("{}")), None).is_err());
    }

    #[test]
    fn release_metadata_requires_the_exact_tor_release_get_route() {
        let url = format!("https://{POOL}/api/native/releases");
        assert!(binding("release", &checked(&url, None), None).is_ok());
        assert!(binding("release", &checked(&url, Some("{}")), None).is_err());
        assert!(binding("public", &checked(&url, None), None).is_err());
        assert!(binding("pool-sync", &checked(&url, None), None).is_err());
        for denied in [
            format!("{url}?"),
            format!("{url}?wallet=hidden"),
            format!("{url}/"),
            format!("{url}/latest"),
            format!("https://{POOL}/api/native/%72eleases"),
            "https://other.example/api/native/releases".into(),
        ] {
            assert!(
                binding("release", &checked(&denied, None), None).is_err(),
                "{denied}"
            );
        }
    }

    #[test]
    fn a_spend_read_may_carry_only_its_hold() {
        let read = format!("https://{POOL}/api/rollup/spends/{}", "ab".repeat(16));
        let key = binding("pool-operation", &checked(&read, None), None).unwrap();
        for held in [format!("{read}?wait=20"), format!("{read}?wait=5")] {
            assert_eq!(
                binding("pool-operation", &checked(&held, None), None).unwrap(),
                key,
                "{held}"
            );
        }
        for denied in [
            format!("{read}?wait=abc"),
            format!("{read}?wait=100"),
            format!("{read}?wait="),
            format!("{read}?wait=20&wait=5"),
            format!("{read}?wait=20&from=1"),
            format!("{read}?from=1"),
        ] {
            assert!(
                binding("pool-operation", &checked(&denied, None), None).is_err(),
                "{denied}"
            );
        }
        for denied in [
            format!("{read}/sign?wait=20"),
            format!("https://{POOL}/api/rollup/spends?wait=20"),
        ] {
            assert!(
                binding(
                    "pool-operation",
                    &checked(&denied, Some(&format!(r#"{{"id":"{}"}}"#, "ab".repeat(16)))),
                    None
                )
                .is_err(),
                "{denied}"
            );
        }
    }

    #[test]
    fn purpose_cannot_escape_pinned_service_or_relabel_protected_routes() {
        assert!(binding("public", &checked("https://example.org/", None), None).is_err());
        for purpose in ["public", "lnurl", "swap", "discovery", "ark"] {
            assert!(
                binding(
                    purpose,
                    &checked(
                        "https://mutinynet.arkade.sh/v1/indexer/vtxos?scripts=aa",
                        None
                    ),
                    None
                )
                .is_err()
            );
        }
        assert!(
            binding(
                "public",
                &checked(
                    "https://shielded.mutinynet.arkade.sh/api/rollup/status",
                    None
                ),
                None
            )
            .is_ok()
        );
        assert!(
            binding(
                "discovery",
                &checked("https://check.torproject.org/api/ip", None),
                None
            )
            .is_ok()
        );
    }

    #[test]
    fn grouped_indexer_reads_and_subscriptions_are_rejected() {
        assert!(
            binding(
                "indexer",
                &checked(
                    "https://mutinynet.arkade.sh/v1/indexer/vtxos?scripts=aa&scripts=bb",
                    None
                ),
                None
            )
            .is_err()
        );
        assert!(
            binding(
                "indexer",
                &checked(
                    "https://mutinynet.arkade.sh/v1/indexer/vtxos?scripts=aa,bb",
                    None
                ),
                None
            )
            .is_err()
        );
        assert!(
            binding(
                "indexer",
                &checked(
                    "https://mutinynet.arkade.sh/v1/indexer/script/subscribe",
                    Some(r#"{"scripts":["aa","bb"]}"#)
                ),
                None
            )
            .is_err()
        );
        assert_eq!(
            binding(
                "indexer",
                &checked(
                    "https://mutinynet.arkade.sh/v1/indexer/script/subscribe",
                    Some(r#"{"scripts":["aa"]}"#)
                ),
                None
            )
            .unwrap(),
            "scripts|aa"
        );
        assert!(
            binding(
                "indexer",
                &checked(
                    "https://mutinynet.arkade.sh/v1/indexer/script/subscription/forged",
                    None
                ),
                Some("real")
            )
            .is_err()
        );
    }

    #[test]
    fn indexer_queries_isolate_each_checkpoint_and_boarding_outpoint() {
        let id = "ab".repeat(32);
        let read = |tail: &str| {
            let url = format!("https://{ARK}/v1/indexer/{tail}");
            binding("indexer", &checked(&url, None), None)
        };
        let tx = format!("virtualTxs?txids={id}");
        let outpoint = format!("utxos?outpoints={id}%3A1");
        assert_eq!(
            read(&tx).unwrap(),
            read(&format!("virtualTx/{id}")).unwrap()
        );
        assert_eq!(read(&outpoint).unwrap(), format!("utxo|{id}:1"));
        for item in [tx, outpoint] {
            let paged = format!("{item}&page.index=0&page.size=10");
            assert_eq!(read(&item).unwrap(), read(&paged).unwrap());
            for extra in [
                ",aa",
                "&outpoints=aa",
                "&txids=bb",
                "&scripts=aa",
                "&page.size=x",
            ] {
                assert!(read(&format!("{item}{extra}")).is_err());
            }
        }
        assert!(read(&format!("utxos?outpoints={id}:4294967296")).is_err());
        assert!(read("utxos?scripts=aa").is_err());
        assert!(read("virtualTxs?page.size=10").is_err());
    }

    #[test]
    fn emitted_wallet_urls_match_the_native_policy() {
        let txid = "ab".repeat(32);
        for (purpose, url) in [
            (
                "assets",
                format!("https://{POOL}/api/rollup/proving/epoch-spend.zkey?v={txid}"),
            ),
            ("pool-sync", format!("https://{POOL}/api/rollup/status")),
            (
                "pool-sync",
                format!("https://{POOL}/api/rollup/batches?from=100&limit=100"),
            ),
            (
                "indexer",
                format!(
                    "https://{ARK}/v1/indexer/vtxos?scripts=5120{txid}&spendableOnly=true&spentOnly=false&recoverableOnly=true&pendingOnly=false&renewableOnly=false&after=0&before=0&page.index=1&page.size=50"
                ),
            ),
            (
                "indexer",
                format!(
                    "https://{ARK}/v1/indexer/vtxos?outpoints={txid}%3A0&page.index=0&page.size=50"
                ),
            ),
            (
                "indexer",
                format!("https://{ARK}/v1/indexer/virtualTx/{txid}"),
            ),
            ("public", format!("https://{ESPLORA}/api/fee-estimates")),
            (
                "esplora",
                format!("https://{ESPLORA}/api/address/tb1qaddress/utxo"),
            ),
            ("esplora", format!("https://{ESPLORA}/api/tx/{txid}/status")),
        ] {
            assert!(
                binding(purpose, &checked(&url, None), None).is_ok(),
                "{purpose}: {url}"
            );
        }
        assert!(
            binding(
                "assets",
                &checked(
                    &format!("https://{POOL}/api/rollup/proving/epoch-join.wasm?v=unique-tracker"),
                    None
                ),
                None
            )
            .is_err()
        );
        assert!(
            binding(
                "pool-sync",
                &checked(
                    &format!("https://{POOL}/api/rollup/scan?from=1&limit=1"),
                    None
                ),
                None
            )
            .is_err()
        );
        assert!(
            binding(
                "public",
                &checked("https://mutinynet.arkade.sh/v1/info?item=hidden", None),
                None
            )
            .is_err()
        );
    }
}
