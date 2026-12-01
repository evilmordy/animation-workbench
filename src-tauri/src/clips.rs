#![cfg_attr(not(test), allow(dead_code))]

pub const MIN_CLIP_MS: i64 = 500;
pub const MAX_CLIPS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Clip {
    pub id: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub prompt: String,
}

fn sort_clips(mut clips: Vec<Clip>) -> Vec<Clip> {
    clips.sort_by(|left, right| {
        left.start_ms
            .cmp(&right.start_ms)
            .then(left.end_ms.cmp(&right.end_ms))
            .then(left.id.cmp(&right.id))
    });
    clips
}

pub fn load_clips(duration_ms: i64, value: &serde_json::Value) -> Result<Vec<Clip>, &'static str> {
    let object = value.as_object().ok_or("不是项目")?;
    let Some(raw) = object.get("clips") else {
        return Ok(Vec::new());
    };
    let items = raw.as_array().ok_or("片段不对")?;
    if items.len() > MAX_CLIPS {
        return Err("片段太多");
    }
    let mut clips: Vec<Clip> = Vec::new();
    for item in items {
        let record = item.as_object().ok_or("片段不对")?;
        let id = record
            .get("id")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        let start_ms = record
            .get("startMs")
            .and_then(|item| item.as_i64())
            .ok_or("片段不对")?;
        let end_ms = record
            .get("endMs")
            .and_then(|item| item.as_i64())
            .ok_or("片段不对")?;
        let prompt = record
            .get("prompt")
            .and_then(|item| item.as_str())
            .ok_or("片段不对")?;
        if id.is_empty()
            || id.len() > 80
            || start_ms < 0
            || end_ms > duration_ms
            || end_ms - start_ms < MIN_CLIP_MS
            || prompt.chars().count() > 4_000
        {
            return Err("片段不对");
        }
        if clips.iter().any(|clip| clip.id == id) {
            return Err("片段不对");
        }
        if clips.last().is_some_and(|clip| start_ms < clip.start_ms) {
            return Err("片段不对");
        }
        clips.push(Clip {
            id: id.to_string(),
            start_ms,
            end_ms,
            prompt: prompt.to_string(),
        });
    }
    Ok(clips)
}

pub fn add_clip(
    clips: &[Clip],
    duration_ms: i64,
    id: &str,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<Clip>, &'static str> {
    if clips.len() >= MAX_CLIPS {
        return Err("片段太多");
    }
    let start = start_ms.min(end_ms).clamp(0, duration_ms);
    let end = start_ms.max(end_ms).clamp(0, duration_ms);
    if end - start < MIN_CLIP_MS {
        return Err("片段太短");
    }
    let mut next = clips.to_vec();
    next.push(Clip {
        id: id.to_string(),
        start_ms: start,
        end_ms: end,
        prompt: String::new(),
    });
    Ok(sort_clips(next))
}

pub fn move_edge(
    clips: &[Clip],
    duration_ms: i64,
    id: &str,
    edge: &str,
    time_ms: i64,
) -> Vec<Clip> {
    let Some(index) = clips.iter().position(|clip| clip.id == id) else {
        return clips.to_vec();
    };
    let current = &clips[index];
    let (start_ms, end_ms) = if edge == "start" {
        let start = time_ms.clamp(0, current.end_ms - MIN_CLIP_MS);
        (start, current.end_ms)
    } else {
        let end = time_ms.clamp(current.start_ms + MIN_CLIP_MS, duration_ms);
        (current.start_ms, end)
    };
    if start_ms == current.start_ms && end_ms == current.end_ms {
        return clips.to_vec();
    }
    let mut next = clips.to_vec();
    next[index].start_ms = start_ms;
    next[index].end_ms = end_ms;
    sort_clips(next)
}

pub fn set_prompt(clips: &[Clip], id: &str, prompt: &str) -> Vec<Clip> {
    let prompt: String = prompt.chars().take(4_000).collect();
    clips
        .iter()
        .map(|clip| {
            if clip.id == id {
                Clip {
                    prompt: prompt.clone(),
                    ..clip.clone()
                }
            } else {
                clip.clone()
            }
        })
        .collect()
}

pub fn remove_clip(clips: &[Clip], id: &str) -> Result<Vec<Clip>, &'static str> {
    if !clips.iter().any(|clip| clip.id == id) {
        return Err("找不到片段");
    }
    Ok(clips.iter().filter(|clip| clip.id != id).cloned().collect())
}

pub fn fit_duration(clips: &[Clip], duration_ms: i64) -> Vec<Clip> {
    let fitted = clips
        .iter()
        .filter_map(|clip| {
            let start_ms = clip.start_ms.clamp(0, duration_ms);
            let end_ms = clip.end_ms.clamp(0, duration_ms);
            if end_ms - start_ms < MIN_CLIP_MS {
                None
            } else if start_ms == clip.start_ms && end_ms == clip.end_ms {
                Some(clip.clone())
            } else {
                Some(Clip {
                    start_ms,
                    end_ms,
                    ..clip.clone()
                })
            }
        })
        .collect();
    sort_clips(fitted)
}

#[cfg(test)]
mod tests {
    use super::{add_clip, fit_duration, load_clips, move_edge, remove_clip, set_prompt, Clip};

    fn clip(id: &str, start_ms: i64, end_ms: i64) -> Clip {
        Clip {
            id: id.to_string(),
            start_ms,
            end_ms,
            prompt: String::new(),
        }
    }

    fn project(clips: &str) -> serde_json::Value {
        let clips = if clips.is_empty() {
            String::new()
        } else {
            format!(",{clips}")
        };
        serde_json::from_str(&format!(
            r#"{{"version":2,"durationMs":12000,"prompt":"","code":"return root;","cues":[],"breakpoints":[]{clips}}}"#
        ))
        .expect("json")
    }

    #[test]
    fn missing_clips_load_as_empty_and_invalid_ranges_fail() {
        let legacy = project("");
        assert!(load_clips(12_000, &legacy).expect("legacy").is_empty());
        let kept = load_clips(
            12_000,
            &project(r#""clips":[{"id":"a","startMs":1000,"endMs":3000,"prompt":"重讲"}]"#),
        )
        .expect("kept");
        assert_eq!(kept[0].prompt, "重讲");
        assert!(load_clips(
            12_000,
            &project(r#""clips":[{"id":"a","startMs":100,"endMs":200,"prompt":""}]"#)
        )
        .is_err());
        assert!(load_clips(
            12_000,
            &project(r#""clips":[{"id":"a","startMs":5000,"endMs":4000,"prompt":""}]"#)
        )
        .is_err());
        assert!(load_clips(
            12_000,
            &project(r#""clips":[{"id":"a","startMs":0,"endMs":20000,"prompt":""}]"#)
        )
        .is_err());
        assert!(load_clips(
            12_000,
            &project(
                r#""clips":[{"id":"a","startMs":2000,"endMs":3000,"prompt":""},{"id":"a","startMs":4000,"endMs":5000,"prompt":""}]"#
            )
        )
        .is_err());
    }

    #[test]
    fn add_move_prompt_and_remove_keep_a_real_range() {
        let added = add_clip(&[], 12_000, "a", 8_000, 1_000).expect("add");
        assert_eq!(added, vec![clip("a", 1_000, 8_000)]);
        assert!(add_clip(&added, 12_000, "b", 100, 200).is_err());
        let moved = move_edge(&added, 12_000, "a", "start", 7_900);
        assert_eq!(moved[0].start_ms, 7_500);
        let end = move_edge(&moved, 12_000, "a", "end", 20_000);
        assert_eq!(end[0].end_ms, 12_000);
        let prompted = set_prompt(&end, "a", "重讲");
        assert_eq!(prompted[0].prompt, "重讲");
        let removed = remove_clip(&prompted, "a").expect("remove");
        assert!(removed.is_empty());
        assert!(remove_clip(&removed, "a").is_err());
    }

    #[test]
    fn shortening_the_film_trims_or_drops_clips() {
        let clips = vec![
            clip("keep", 2_000, 4_000),
            clip("trim", 10_000, 12_000),
            clip("drop", 10_800, 12_000),
        ];
        let fitted = fit_duration(&clips, 11_000);
        assert_eq!(fitted.len(), 2);
        assert_eq!(fitted[0], clip("keep", 2_000, 4_000));
        assert_eq!(fitted[1].id, "trim");
        assert_eq!((fitted[1].start_ms, fitted[1].end_ms), (10_000, 11_000));
        let whole = fit_duration(&[clip("all", 0, 12_000)], 3_000);
        assert_eq!(whole, vec![clip("all", 0, 3_000)]);
    }
}
