use serde_json::json;

use super::*;
use crate::ai::convo::Usage;

fn today() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 12, 2).unwrap()
}

fn vault() -> (tempfile::TempDir, Vault) {
    let tmp = tempfile::tempdir().unwrap();
    let v = Vault::create(tmp.path()).unwrap();
    v.create_topic("", "Physics").unwrap();
    v.create_topic("Physics", "Motion").unwrap();
    v.write_note(
        "Physics/Motion/Motion.md",
        "# Motion\n\nSpeed is distance over time.\n",
    )
    .unwrap();
    (tmp, v)
}

fn call(id: &str, name: &str, input: Value) -> Block {
    Block::ToolUse {
        id: id.into(),
        name: name.into(),
        input,
        signature: None,
    }
}

fn says(blocks: Vec<Block>, stop: Stop) -> ConvoResponse {
    ConvoResponse {
        blocks,
        usage: Usage::default(),
        stop,
    }
}

fn opts() -> RequestOptions {
    RequestOptions {
        system: "Be a tutor.".into(),
        max_tokens: 4096,
        effort: Effort::Medium,
        cache: CacheRetention::Short,
        quiz_style: "mixed".into(),
    }
}

fn last_user_text(l: &Lesson) -> String {
    let m = l.messages.last().unwrap();
    assert_eq!(m.role, Role::User);
    m.blocks
        .iter()
        .map(|b| match b {
            Block::Text { text } => text.clone(),
            Block::ToolResult { content, .. } => content.clone(),
            _ => String::new(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn a_whole_lesson_from_probe_to_finish() {
    let (_t, v) = vault();
    let mut l = v
        .create_lesson("Physics/Motion", "Understand speed")
        .unwrap();
    assert!(l.note.starts_with("Physics/Motion/Lessons/"));
    assert!(l.ready_to_send());
    let r = l.request(&opts());
    assert_eq!(r.tools.len(), tools::all().len());
    assert!(r.system.contains("Quiz style"));

    // Reading tools run straight away, and the conversation goes on.
    let next = l.apply(
        &v,
        says(
            vec![
                Block::Text {
                    text: "Let me look at your notes.".into(),
                },
                call("c1", tools::LOOK, json!({"path": "Physics/Motion"})),
                call("c2", tools::RECORD, json!({"topic": ""})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Continue);
    assert!(l.ready_to_send());
    let results = &l.messages.last().unwrap().blocks;
    assert_eq!(results.len(), 2);
    assert!(
        matches!(&results[0], Block::ToolResult { content, is_error: false, .. } if content.contains("distance over time"))
    );

    // A question waits for the learner, holding the other results back.
    let next = l.apply(
        &v,
        says(
            vec![
                call("c3", tools::SEARCH, json!({"query": "speed"})),
                call(
                    "c4",
                    tools::ASK,
                    json!({"kind": "multiple_choice", "purpose": "probe", "prompt": "Speed is…", "options": ["distance/time", "time/distance"], "correct": 0, "why": "By definition."}),
                ),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);
    assert_eq!(l.status, Status::Question);
    assert!(!l.ready_to_send());
    assert_eq!(l.held_results.len(), 1);
    assert_eq!(l.pending_question().unwrap().prompt, "Speed is…");

    assert!(l.answer(Answer::default()).is_err());
    assert!(l
        .answer(Answer {
            choice: Some(5),
            ..Default::default()
        })
        .is_err());
    l.answer(Answer {
        choice: Some(1),
        confidence: Some(80),
        thinking: Some("time goes on top".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(l.status, Status::Working);
    let sent = last_user_text(&l);
    assert!(sent.contains("which is wrong"));
    assert!(sent.contains("Confidence: 80%"));
    assert!(sent.contains("time goes on top"));
    // The held search result goes back first, then the answer.
    assert_eq!(l.messages.last().unwrap().blocks.len(), 2);
    let q = l.transcript.iter().find_map(|e| match e {
        Entry::Question(q) => Some(q),
        _ => None,
    });
    assert_eq!(q.unwrap().right, Some(false));

    // Hand off, plan and teach.
    let next = l.apply(
        &v,
        says(
            vec![
                call("c5", tools::HAND_OFF, json!({"goal": "speed", "floor": "distance", "ceiling": "ratios", "summary": "flips the ratio"})),
                call(
                    "c6",
                    tools::SET_PLAN,
                    json!({"steps": [
                        {"id": "dist", "label": "Distance", "needs": [], "foundation": true},
                        {"id": "ratio", "label": "Rates as ratios", "needs": ["dist"]},
                        {"id": "speed", "label": "Speed", "needs": ["ratio", "nope"]}
                    ]}),
                ),
                call("c7", tools::MARK_STEP, json!({"id": "ratio", "state": "current"})),
                call("c8", tools::PROFILE, json!({"profile": "## Misconceptions\n- Flips the ratio"})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Continue);
    assert_eq!(l.phase, Phase::Teach);
    assert_eq!(l.plan.len(), 3);
    assert_eq!(l.plan[2].needs, vec!["ratio".to_string()]);
    assert_eq!(l.plan[1].state, "current");
    assert!(v
        .read_text("Physics/Motion/Lessons/Learner profile.md")
        .unwrap()
        .contains("Flips the ratio"));
    assert!(tools::learner_record(&v, "Physics/Motion", today()).contains("Flips the ratio"));

    // Plain text with no tools: the tutor waits for a reply.
    let next = l.apply(
        &v,
        says(
            vec![Block::Text {
                text: "Any questions?".into(),
            }],
            Stop::EndTurn,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);
    assert_eq!(l.status, Status::Reply);
    l.reply("Nope, go on").unwrap();
    assert!(l.ready_to_send());

    // Finish.
    let next = l.apply(
        &v,
        says(
            vec![call(
                "c9",
                tools::FINISH,
                json!({"summary": "Speed is distance over time."}),
            )],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Done);
    assert_eq!(l.status, Status::Done);
    assert_eq!(l.messages.last().unwrap().role, Role::Assistant);

    v.save_lesson(&l).unwrap();
    let md = v.read_text(&l.note).unwrap();
    assert!(md.contains("lesson: "));
    assert!(md.contains("**Question.** Speed is…"));
    assert!(md.contains("B) time/distance ✗"));
    assert!(md.contains("Thinking: time goes on top"));
    assert!(md.contains("Speed is distance over time."));

    // It loads back, and lists with the earlier lessons.
    let back = v.load_lesson(&l.note).unwrap();
    assert_eq!(back.topic, "Physics/Motion");
    assert_eq!(back.messages, l.messages);
    let list = list_lessons(&v, "Physics/Motion");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].steps, 3);
    assert!(tools::learner_record(&v, "Physics/Motion", today()).contains("Earlier lessons"));

    // The lessons folder isn't a topic.
    let tree = v.tree().unwrap();
    let text = format!("{tree:?}");
    assert!(!text.contains("Lessons"));
    assert!(v.create_topic("Physics", "Lessons").is_err());

    v.delete_lesson(&l.note).unwrap();
    assert!(list_lessons(&v, "Physics/Motion").is_empty());
}

#[test]
fn bad_tool_calls_are_sent_back_as_errors() {
    let (_t, v) = vault();
    let mut l = v.create_lesson("Physics/Motion", "speed").unwrap();
    l.apply(
        &v,
        says(
            vec![
                call("a", tools::ASK, json!({"kind": "multiple_choice", "purpose": "probe", "prompt": "Q?", "options": ["x", "y"]})),
                call("b", tools::MARK_STEP, json!({"id": "nothing", "state": "done"})),
                call("c", "made_up", json!({})),
                call("d", tools::SET_PLAN, json!({"steps": [
                    {"id": "a", "label": "A", "needs": ["b"]},
                    {"id": "b", "label": "B", "needs": ["a"]}
                ]})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    // The question had no committed answer, so it wasn't asked.
    assert_eq!(l.status, Status::Working);
    let errs = l
        .messages
        .last()
        .unwrap()
        .blocks
        .iter()
        .filter(|b| matches!(b, Block::ToolResult { is_error: true, .. }))
        .count();
    assert_eq!(errs, 4);
    assert!(l.plan.is_empty());

    // Two questions at once: only the first is shown.
    l.apply(
        &v,
        says(
            vec![
                call("e", tools::ASK, json!({"kind": "free_recall", "purpose": "probe", "prompt": "Define speed", "answer": "distance over time"})),
                call("f", tools::ASK, json!({"kind": "free_recall", "purpose": "probe", "prompt": "Again", "answer": "x"})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(l.status, Status::Question);
    assert_eq!(l.held_results.len(), 1);
    l.answer(Answer {
        text: Some("how far per time".into()),
        ..Default::default()
    })
    .unwrap();
    let sent = last_user_text(&l);
    assert!(sent.contains("committed answer: \"distance over time\""));
    // Every call has a result.
    assert_eq!(l.messages.last().unwrap().blocks.len(), 2);
}

#[test]
fn messages_steer_skip_questions_and_continue() {
    let (_t, v) = vault();
    let mut l = v.create_lesson("Physics/Motion", "speed").unwrap();
    // While the tutor works, a message waits for the next step.
    l.reply("Use cars as examples").unwrap();
    assert_eq!(l.steers.len(), 1);
    l.apply(
        &v,
        says(
            vec![call("a", tools::SEARCH, json!({"query": "car"}))],
            Stop::ToolUse,
        ),
        today(),
    );
    assert!(last_user_text(&l).contains("Use cars as examples"));
    assert!(l.steers.is_empty());

    // A message instead of an answer closes the question.
    l.apply(
        &v,
        says(vec![call("q", tools::ASK, json!({"kind": "choose", "purpose": "clarify", "prompt": "Which?", "options": ["a", "b"]}))], Stop::ToolUse),
        today(),
    );
    l.reply("Actually, I mean velocity").unwrap();
    assert_eq!(l.status, Status::Working);
    assert!(l.pending_question().is_none());
    assert!(last_user_text(&l).contains("wrote to you instead"));

    // A cut-off answer is continued, but not forever.
    for _ in 0..MAX_CONTINUES {
        let next = l.apply(
            &v,
            says(
                vec![Block::Text {
                    text: "Long…".into(),
                }],
                Stop::MaxTokens,
            ),
            today(),
        );
        assert_eq!(next, Next::Continue);
        assert!(last_user_text(&l).contains("cut off"));
    }
    let next = l.apply(
        &v,
        says(
            vec![Block::Text {
                text: "Long…".into(),
            }],
            Stop::MaxTokens,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);
    assert!(matches!(l.status, Status::Failed { .. }));

    // Typing after a failure retries with the message added.
    l.reply("Shorter please").unwrap();
    assert_eq!(l.status, Status::Working);
    assert!(l.ready_to_send());

    // Already knowing a step.
    l.plan.push(PlanStep {
        id: "s".into(),
        label: "Speed".into(),
        needs: vec![],
        foundation: false,
        state: "todo".into(),
    });
    l.status = Status::Reply;
    l.messages.push(Message::assistant("ok"));
    l.already_know("s").unwrap();
    assert!(last_user_text(&l).contains("I already know \"Speed\""));
    assert!(l.already_know("nope").is_err());
}

#[test]
fn long_lessons_are_condensed() {
    let (_t, v) = vault();
    let mut l = v.create_lesson("Physics/Motion", "speed").unwrap();
    let big = "word ".repeat(8_000);
    for i in 0..12 {
        l.apply(
            &v,
            says(
                vec![
                    Block::Text {
                        text: format!("Part {i}. {big}"),
                    },
                    call(&format!("c{i}"), tools::SEARCH, json!({"query": "speed"})),
                ],
                Stop::ToolUse,
            ),
            today(),
        );
    }
    l.count(
        &Usage {
            input: 90_000,
            ..Default::default()
        },
        10,
        200_000,
    );
    assert!(l.needs_condensing(60_000));
    assert!(!l.needs_condensing(100_000));
    let (req, cut) = l.condense_request("Condense.", 2000).unwrap();
    assert!(req.tools.is_empty());
    assert!(cut > 1 && cut < l.messages.len());
    assert_eq!(l.messages[cut].role, Role::Assistant);
    let before = l.messages.len();
    let old = l.condense(cut, "They know distance.");
    assert_eq!(old.len(), cut);
    assert_eq!(l.messages.len(), before - cut + 1);
    assert_eq!(l.messages[0].role, Role::User);
    assert!(last_user_text(&Lesson {
        messages: vec![l.messages[0].clone()],
        ..l.clone()
    })
    .contains("They know distance."));
    assert_eq!(l.messages[1].role, Role::Assistant);
    assert_eq!(l.stats.condensed, 1);
    v.archive_lesson_messages(&l.id, &old).unwrap();

    // A short lesson has nothing to condense.
    let short = Lesson::new("Physics/Motion", "x");
    assert!(short.condense_request("c", 100).is_none());
}

#[test]
fn lessons_stay_out_of_shared_topics() {
    let (_t, v) = vault();
    let l = v.create_lesson("Physics/Motion", "speed").unwrap();
    v.save_lesson(&l).unwrap();
    v.write_note(
        &tools::profile_path("Physics/Motion"),
        "# Learner profile\n",
    )
    .unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let out = tmp.path().join("m.studyaid");
    v.export_pack("Physics/Motion", &out, today()).unwrap();
    let zip = zip::ZipArchive::new(std::fs::File::open(&out).unwrap()).unwrap();
    let names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    assert!(names.iter().all(|n| !n.contains("Lessons")), "{names:?}");
}

#[test]
fn titles_and_cycles() {
    assert_eq!(title_for("What is a/b? #1"), "What is a b 1");
    assert_eq!(title_for("  "), "Lesson");
    let s = |id: &str, needs: &[&str]| PlanStep {
        id: id.into(),
        label: id.into(),
        needs: needs.iter().map(|n| n.to_string()).collect(),
        foundation: false,
        state: "todo".into(),
    };
    assert!(!has_cycle(&[
        s("a", &[]),
        s("b", &["a"]),
        s("c", &["a", "b"])
    ]));
    assert!(has_cycle(&[s("a", &["c"]), s("b", &["a"]), s("c", &["b"])]));
}

#[test]
fn lessons_start_from_the_learners_material() {
    let (t, v) = vault();
    std::fs::write(t.path().join("Physics/Motion/Textbook.pdf"), b"%PDF-1").unwrap();
    let pages: Vec<String> = (1..=200)
        .map(|i| format!("Section {i}\n{}", "Velocity and time. ".repeat(50)))
        .collect();
    v.save_pdf_text("Physics/Motion/Textbook.pdf", pages)
        .unwrap();
    let mut l = v
        .create_lesson_from(
            "Physics/Motion",
            "speed",
            &[
                "Physics/Motion/Textbook.pdf".into(),
                "Physics/Nope.md".into(),
            ],
        )
        .unwrap();
    assert_eq!(l.sources, vec!["Physics/Motion/Textbook.pdf".to_string()]);
    let first = l.messages[0].text();
    assert!(
        first.contains("Teach me from my own material first"),
        "{first}"
    );
    assert!(first.contains("Physics/Motion/Textbook.pdf (200 pages)"));

    // The tutor reads the outline, then pages.
    l.apply(
        &v,
        says(
            vec![
                call(
                    "a",
                    tools::LOOK,
                    json!({"path": "Physics/Motion/Textbook.pdf"}),
                ),
                call(
                    "b",
                    tools::LOOK,
                    json!({"path": "Physics/Motion/Textbook.pdf", "pages": "41-42"}),
                ),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    let sent = last_user_text(&l);
    assert!(sent.contains("p150: Section 150"));
    assert!(sent.contains("--- Page 42 ---"));
    assert!(l.transcript.iter().any(
        |e| matches!(e, Entry::Activity { text } if text == "Read Textbook.pdf, pages 41-42")
    ));

    // Without a choice, everything in the topic is used.
    let all = v.create_lesson("Physics/Motion", "x").unwrap();
    assert!(all.sources.iter().any(|s| s.ends_with("Motion.md")));
}

#[test]
fn linked_textbook_pages_come_first() {
    let (t, v) = vault();
    // The textbook lives in another topic; the overview links its pages.
    std::fs::write(t.path().join("Physics/Book.pdf"), b"%PDF-1").unwrap();
    v.save_pdf_text(
        "Physics/Book.pdf",
        (1..=300).map(|i| format!("Page {i}")).collect(),
    )
    .unwrap();
    v.write_note(
        "Physics/Motion/Motion.md",
        "# Motion\n\nRead [[Book.pdf#page=40-48|Book, pages 40-48]] and [[Book.pdf#page=60]].\n",
    )
    .unwrap();
    let m = v.material("Physics/Motion");
    assert_eq!(m[0].path, "Physics/Book.pdf");
    assert_eq!(m[0].range.as_deref(), Some("40-48, 60"));
    assert_eq!(m[0].pages, Some(300));

    let l = v.create_lesson("Physics/Motion", "speed").unwrap();
    assert_eq!(l.sources[0], "Physics/Book.pdf#page=40-48, 60");
    let first = l.messages[0].text();
    assert!(
        first.contains(
            "- Physics/Book.pdf (300 pages): this topic is on pages 40-48, 60, so read those first"
        ),
        "{first}"
    );
    assert!(first.contains("Teach mainly from those"));

    // A range typed in the Learn dialog.
    let l = v
        .create_lesson_from(
            "Physics/Motion",
            "speed",
            &["Physics/Book.pdf#page=p12–14".into()],
        )
        .unwrap();
    assert_eq!(l.sources, vec!["Physics/Book.pdf#page=12-14".to_string()]);
}
