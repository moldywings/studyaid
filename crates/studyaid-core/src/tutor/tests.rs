use serde_json::json;

use super::visual;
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
        extras: String::new(),
        grading: Default::default(),
        practice: "Be a coach.".into(),
        research: false,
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
    assert_eq!(r.tools.len(), tools::all(false).len());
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

#[test]
fn figures_images_and_demos() {
    let (t, v) = vault();
    let mut l = v.create_lesson("Physics/Motion", "speed").unwrap();
    // A little PNG in the library.
    let png = visual::render_png(r#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="red"/></svg>"#).unwrap();
    std::fs::write(t.path().join("Physics/Motion/cell.png"), &png).unwrap();
    std::fs::write(t.path().join("Physics/Motion/Book.pdf"), b"%PDF-1").unwrap();
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><line x1="0" y1="50" x2="200" y2="50" stroke="black"/></svg>"#;
    let next = l.apply(
        &v,
        says(
            vec![
                call("f", tools::FIGURE, json!({"svg": svg, "caption": "A line"})),
                call("d", tools::DEMO, json!({"title": "Speed", "html": "<input type=range><script>1</script>", "caption": "Slide it"})),
                call("i", tools::SHOW_IMAGE, json!({"path": "Physics/Motion/cell.png", "caption": "A cell", "marks": [{"kind": "arrow", "x": 100, "y": 100, "x2": 500, "y2": 500, "text": "here"}]})),
                call("p", tools::SHOW_IMAGE, json!({"path": "Physics/Motion/Book.pdf", "page": 3, "region": {"x": 0, "y": 0.5, "w": 1, "h": 0.5}, "caption": "Figure 2.1"})),
                call("k", tools::IDEAS, json!({"topic": "", "query": ""})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    // The PDF page needs the window first.
    assert_eq!(next, Next::Outside);
    assert!(l.can_go() && !l.ready_to_send());
    assert_eq!(l.outside.len(), 1);
    assert_eq!(l.outside[0].id, "p");
    // It survives a save and load while waiting.
    v.save_lesson(&l).unwrap();
    let mut l = v.load_lesson(&l.note).unwrap();
    let next = l.finish_outside(
        &v,
        vec![OutsideReply {
            id: "p".into(),
            png: Some(png.clone()),
            ..Default::default()
        }],
    );
    assert_eq!(next, Next::Continue);
    let m = l.messages.last().unwrap();
    // Results first (in call order), then the pictures for the tutor.
    let kinds: Vec<&str> = m
        .blocks
        .iter()
        .map(|b| match b {
            Block::ToolResult { id, .. } => id.as_str(),
            Block::Picture(_) => "picture",
            _ => "other",
        })
        .collect();
    assert_eq!(
        kinds,
        ["f", "d", "i", "p", "k", "picture", "picture", "picture"]
    );
    let text = last_user_text(&l);
    assert!(text.contains("Showed figure fig1"));
    assert!(text.contains("Showed image img1"));
    assert!(text.contains("Showed image img2"));
    assert!(text.contains("No ideas have been recorded"));
    let shown: Vec<&Entry> = l
        .transcript
        .iter()
        .filter(|e| {
            matches!(
                e,
                Entry::Figure { .. } | Entry::Demo { .. } | Entry::Image { .. }
            )
        })
        .collect();
    assert_eq!(shown.len(), 4);
    match shown[3] {
        Entry::Image {
            page, media, width, ..
        } => {
            assert_eq!(*page, Some(3));
            assert_eq!(*width, 300);
            assert!(t
                .path()
                .join("Physics/Motion/Lessons/Media")
                .join(media)
                .exists());
        }
        _ => panic!(),
    }
    let note = std::fs::read_to_string(t.path().join(&l.note)).unwrap_or_default();
    let _ = note;
    assert!(l.to_markdown().contains("![[Media/"));

    // Replacing a figure keeps its place; bad SVG is refused.
    let next = l.apply(
        &v,
        says(
            vec![
                call(
                    "f2",
                    tools::FIGURE,
                    json!({"id": "fig1", "svg": svg, "caption": "Better"}),
                ),
                call(
                    "f3",
                    tools::FIGURE,
                    json!({"svg": "<svg><g", "caption": "x"}),
                ),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Continue);
    assert!(last_user_text(&l).contains("Replaced figure fig1"));
    assert!(last_user_text(&l).contains("couldn't be read"));
    assert!(l.transcript.iter().any(
        |e| matches!(e, Entry::Figure { id, caption, .. } if id == "fig1" && caption == "Better")
    ));

    // A demo that fails in the window: the tutor hears about it.
    l.apply(
        &v,
        says(
            vec![Block::Text {
                text: "Try the demo.".into(),
            }],
            Stop::EndTurn,
        ),
        today(),
    );
    assert_eq!(l.status, Status::Reply);
    assert!(l.demo_problem("demo1", "ReferenceError: x is not defined"));
    assert!(!l.demo_problem("demo1", "again"));
    l.reply("ok").unwrap();
    assert!(last_user_text(&l).contains("Your demo \"Speed\" (id demo1) failed"));
}

#[test]
fn a_practice_session_with_problems_hints_and_work() {
    let (_t, v) = vault();
    let mut l = v
        .create_practice(
            "Physics/Motion",
            "",
            &["Speed is distance over time".into()],
        )
        .unwrap();
    assert!(l.practice && l.phase == Phase::Practice);
    assert!(l.note.contains("/Lessons/") && l.note.contains("Practice"));
    let r = l.request(&opts());
    assert!(r.system.starts_with("Be a coach."));
    assert!(r.tools.iter().any(|t| t.name == tools::PROBLEM));
    assert!(!r.tools.iter().any(|t| t.name == tools::HAND_OFF));
    assert!(!r.tools.iter().any(|t| t.name == tools::WEB_SEARCH));
    let with_web = RequestOptions {
        research: true,
        ..opts()
    };
    assert!(l
        .request(&with_web)
        .tools
        .iter()
        .any(|t| t.name == tools::FETCH_PAGE));
    match &l.messages[0].blocks[0] {
        Block::Text { text } => assert!(text.contains("Speed is distance over time")),
        _ => panic!(),
    }

    // A problem without a committed solution is refused.
    let next = l.apply(
        &v,
        says(
            vec![call("a", tools::PROBLEM, json!({"mode": "recall", "template": "plain", "ideas": [], "prompt": "What is speed?", "answer_kind": "text", "solution": ""}))],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Continue);
    assert!(last_user_text(&l).contains("solution"));
    assert!(l.open_problem().is_none());

    // A proper one waits for the learner.
    let next = l.apply(
        &v,
        says(
            vec![
                Block::Text { text: "Here's one.".into() },
                call("b", tools::PROBLEM, json!({"mode": "recall", "template": "reverse", "ideas": ["speed"], "prompt": "A car goes 100 m at 20 m/s. How long does it take?", "answer_kind": "text", "solution": "t = d/v = 5 s"})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);
    assert_eq!(l.status, Status::Reply);
    assert_eq!(l.open_problem().unwrap().id, "p1");

    // A hint sends the held result with the learner's message.
    l.hint().unwrap();
    assert_eq!(l.open_problem().unwrap().hints, 1);
    assert!(last_user_text(&l).contains("hint"));
    assert!(last_user_text(&l).contains("hasn't handed in work"));
    let next = l.apply(
        &v,
        says(
            vec![Block::Text {
                text: "Which formula links them?".into(),
            }],
            Stop::EndTurn,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);

    // Handing in work, with a drawing.
    let png = visual::render_png(r#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="blue"/></svg>"#).unwrap();
    l.submit_work(
        &v,
        Work {
            text: "5 s".into(),
            ..Default::default()
        },
        Some(&png),
    )
    .unwrap();
    assert_eq!(l.status, Status::Working);
    let m = l.messages.last().unwrap();
    assert!(m.blocks.iter().any(|b| matches!(b, Block::Picture(_))));
    assert!(last_user_text(&l).contains("Their answer: \"5 s\""));
    let p = l.open_problem().unwrap();
    assert!(p.work[0].drawing.as_ref().unwrap().ends_with(".png"));
    assert!(l
        .submit_work(
            &v,
            Work {
                text: "again".into(),
                ..Default::default()
            },
            None
        )
        .is_err());

    // Finishing with a problem open is refused; concluding shows the solution.
    l.apply(
        &v,
        says(
            vec![call("c", tools::FINISH_PRACTICE, json!({"summary": "ok"}))],
            Stop::ToolUse,
        ),
        today(),
    );
    assert!(last_user_text(&l).contains("Conclude problem p1 first"));
    l.apply(
        &v,
        says(
            vec![call(
                "d",
                tools::CONCLUDE,
                json!({"problem": "p1", "verdict": "solved", "feedback": "Right."}),
            )],
            Stop::ToolUse,
        ),
        today(),
    );
    assert!(l.open_problem().is_none());
    let md = l.to_markdown();
    assert!(md.contains("**Problem p1** (recall, reverse)"));
    assert!(md.contains("**Solved.** Right."));
    assert!(md.contains("t = d/v = 5 s"));
    assert_eq!(l.info().solved, 1);

    // A code problem needs tests; a drawing can go over a figure shown earlier.
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><line x1="0" y1="50" x2="200" y2="50" stroke="black"/></svg>"#;
    l.apply(
        &v,
        says(
            vec![
                call("e", tools::FIGURE, json!({"svg": svg, "caption": "Axes"})),
                call("f", tools::PROBLEM, json!({"mode": "composition", "template": "plain", "ideas": [], "prompt": "Write it", "answer_kind": "code", "code": {"starter": "function f(){}", "tests": []}, "solution": "x"})),
            ],
            Stop::ToolUse,
        ),
        today(),
    );
    assert!(last_user_text(&l).contains("needs tests"));
    let next = l.apply(
        &v,
        says(
            vec![call("g", tools::PROBLEM, json!({"mode": "composition", "template": "plain", "ideas": [], "prompt": "Sketch v against t", "answer_kind": "drawing", "background": "fig1", "solution": "A straight line"}))],
            Stop::ToolUse,
        ),
        today(),
    );
    assert_eq!(next, Next::Wait);
    let p = l.open_problem().unwrap();
    assert!(p.background.as_ref().unwrap().media.ends_with(".svg"));
    // It survives a save and load while waiting.
    v.save_lesson(&l).unwrap();
    let l = v.load_lesson(&l.note).unwrap();
    assert!(l.practice);
    assert_eq!(l.open_problem().unwrap().id, "p2");
    assert_eq!(l.held_results.len(), 1);
}

#[test]
fn neutral_confidence_pictures_grades_and_leaving_early() {
    let (_t, v) = vault();
    let mut l = v
        .create_lesson("Physics/Motion", "Understand speed")
        .unwrap();
    v.save_lesson(&l).unwrap();
    let ask = |l: &mut Lesson, id: &str, input: Value| {
        let next = l.apply(&v, says(vec![call(id, tools::ASK, input)], Stop::ToolUse), today());
        assert_eq!(next, Next::Wait);
        assert_eq!(l.status, Status::Question);
    };

    // A free recall answer with a photo; the slider left at 50% isn't sent.
    ask(
        &mut l,
        "q1",
        json!({"kind": "free_recall", "purpose": "probe", "prompt": "What is speed?", "answer": "Distance over time"}),
    );
    let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3];
    l.answer_with(
        Some(&v),
        Answer {
            text: Some("distance per time, since faster means more meters each second".into()),
            confidence: Some(50),
            ..Default::default()
        },
        std::slice::from_ref(&jpeg),
    )
    .unwrap();
    let sent = last_user_text(&l);
    assert!(sent.contains("with their reasoning"));
    assert!(!sent.contains("Confidence"));
    assert!(sent.contains("attached a picture"));
    assert!(l.messages.last().unwrap().blocks.iter().any(|b| matches!(b, Block::Picture(_))));
    let q1 = match l.transcript.iter().rev().find(|e| matches!(e, Entry::Question(_))) {
        Some(Entry::Question(q)) => q.clone(),
        _ => unreachable!(),
    };
    let a = q1.answer.unwrap();
    assert_eq!(a.confidence, None);
    assert_eq!(a.attachments.len(), 1);
    assert!(a.attachments[0].ends_with(".jpg"));
    assert!(v.exists(&format!("Physics/Motion/Lessons/Media/{}", a.attachments[0])));

    // Only a photo is an answer too.
    ask(
        &mut l,
        "q2",
        json!({"kind": "free_recall", "purpose": "probe", "prompt": "Show your working", "answer": "d/t", "last_grade": "right"}),
    );
    assert_eq!(l.results(), vec![("q1".to_string(), "What is speed?".to_string(), true)]);
    assert!(l.answer_with(Some(&v), Answer::default(), &[]).is_err());
    l.answer_with(Some(&v), Answer { confidence: Some(90), ..Default::default() }, &[jpeg])
        .unwrap();
    assert!(last_user_text(&l).contains("Confidence: 90%"));

    // A moved slider is sent; the grade arrives with the next question.
    ask(
        &mut l,
        "q3",
        json!({"kind": "multiple_choice", "purpose": "check", "prompt": "Speed is…", "options": ["d/t", "t/d"], "correct": 0, "last_grade": "wrong"}),
    );
    l.answer(Answer { choice: Some(1), ..Default::default() }).unwrap();
    let r = l.results();
    assert_eq!(r.iter().map(|x| x.2).collect::<Vec<_>>(), vec![true, false, false]);

    // The profile it changes, so scrapping can put it back.
    let profile = tools::profile_path("Physics/Motion");
    v.write_note(&profile, "# Learner profile\n\nOld.\n").unwrap();
    l.run_tool(&v, tools::PROFILE, &json!({"profile": "New."}), today(), &mut Vec::new())
        .unwrap();
    assert_eq!(l.profile_before.as_deref(), Some("# Learner profile\n\nOld.\n"));

    // Leaving early, keeping the work: it's logged for weak areas.
    l.end_early().unwrap();
    assert_eq!(l.status, Status::Done);
    assert!(l.ended_early);
    assert!(l.summary.contains("3 answers, 1 right"));
    assert!(l.end_early().is_err());
    v.save_lesson(&l).unwrap();
    v.log_lesson(&l, today()).unwrap();
    v.log_lesson(&l, today()).unwrap();
    let log = fs::read_to_string(v.app_dir().join(LESSONS_LOG)).unwrap();
    assert_eq!(log.lines().count(), 3, "logging again replaces");
    let w = v.weak_areas(today(), 30, Some("Physics/Motion"));
    assert_eq!(w.topics[0].answers, 3);
    assert!(w.items.iter().any(|i| i.kind == "lesson" && i.label == "Speed is…"));

    // Scrapping: the note goes, the log forgets it, the profile goes back.
    v.scrap_lesson(&l.note).unwrap();
    assert!(!v.exists(&l.note));
    assert_eq!(fs::read_to_string(v.app_dir().join(LESSONS_LOG)).unwrap().trim(), "");
    assert!(v.read_text(&profile).unwrap().contains("Old."));
}

#[test]
fn every_session_gets_the_grading_standard() {
    let l = Lesson::new("Physics/Motion", "x");
    // Added after the library's own instructions, so changed ones have it too.
    let s = l.request(&opts()).system;
    assert!(s.starts_with("Be a tutor.") && s.contains("# Judging answers"));
    assert!(s.contains("Don't chase perfect answers"));
    let exact = l.request(&RequestOptions { grading: crate::ai::grading::Grading::Exact, ..opts() }).system;
    assert!(exact.contains("asked for exact grading"));
}

fn problem(id: &str, reviews: &[&str]) -> ConvoResponse {
    says(
        vec![call(
            id,
            tools::PROBLEM,
            json!({"mode": "recall", "template": "plain", "ideas": reviews, "reviews": reviews, "prompt": "Q", "answer_kind": "text", "solution": "A"}),
        )],
        Stop::ToolUse,
    )
}

fn hand_in(l: &mut Lesson, v: &Vault, verdict: &str, missed: &[&str]) {
    let work = Work {
        text: "my answer".into(),
        ..Default::default()
    };
    l.submit_work(v, work, None).unwrap();
    let r = says(
        vec![call(
            "x",
            tools::CONCLUDE,
            json!({"problem": "", "verdict": verdict, "feedback": "", "missed": missed}),
        )],
        Stop::ToolUse,
    );
    l.apply(v, r, today());
}

#[test]
fn a_review_session_schedules_ideas_and_keeps_prerequisites_first() {
    use crate::knowledge::{Extracted, Found, Source};
    let (_t, v) = vault();
    v.create_topic("", "Math").unwrap();
    v.set_prerequisites("Physics", &["Math".into()]).unwrap();
    let mut ids = Vec::new();
    for (topic, text) in [
        ("Physics/Motion", "Speed is distance over time."),
        ("Math", "A slope is rise over run."),
        ("Physics/Motion", "Acceleration is the change in velocity."),
    ] {
        let found = Extracted {
            propositions: vec![Found {
                text: text.into(),
                quote: String::new(),
                same_as: String::new(),
            }],
            chains: vec![],
        };
        let from = Source {
            path: format!("{topic}/Notes.md"),
            kind: "note".into(),
            quote: String::new(),
        };
        v.add_knowledge(topic, found, &from).unwrap();
        ids.push(v.knowledge().propositions.last().unwrap().id.clone());
    }
    let (speed, slope, accel) = (ids[0].as_str(), ids[1].as_str(), ids[2].as_str());
    let mut l = v.create_review("", &ids, today()).unwrap();
    assert!(l.note.contains(" Review "), "{}", l.note);
    assert_eq!(l.review[0].id, slope);
    assert!(last_user_text(&l).contains(&format!("[{slope}] A slope is rise over run. (Math; never reviewed)")));
    assert!(l.request(&opts()).system.contains("# Spaced review"));

    // Physics needs Math, so a problem on speed has to wait.
    assert_eq!(l.apply(&v, problem("a", &[speed]), today()), Next::Continue);
    assert!(last_user_text(&l).contains(&format!("Review [{slope}] first")));
    // An id that isn't recorded is refused too.
    l.apply(&v, problem("b", &["p-nope"]), today());
    assert!(last_user_text(&l).contains("Nothing recorded has the id p-nope"));

    assert_eq!(l.apply(&v, problem("c", &[slope]), today()), Next::Wait);
    // The idea isn't named over the problem: that would give it away.
    assert!(l.open_problem().unwrap().ideas.is_empty());
    hand_in(&mut l, &v, "missed", &[]);
    assert!(last_user_text(&l).contains("needs another go today"));
    assert_eq!(l.review_left().len(), 3);

    // Once it's been tried, the rest can follow; one of two goes wrong.
    assert_eq!(l.apply(&v, problem("d", &[speed, accel]), today()), Next::Wait);
    hand_in(&mut l, &v, "partly", &[accel]);
    assert!(last_user_text(&l).contains(&format!("[{speed}] comes back in 1 days")));
    let left: Vec<&str> = l.review_left().iter().map(|i| i.id.as_str()).collect();
    assert_eq!(left, [slope, accel]);

    // The learner knows better: it was easy. That's said with the next
    // message, and doesn't make the tutor speak up by itself.
    l.rate(&v, "p2", speed, Rating::Easy, today()).unwrap();
    assert_eq!(v.idea_schedules()[speed].interval, 4);
    let next = l.apply(&v, says(vec![Block::Text { text: "Good.".into() }], Stop::EndTurn), today());
    assert_eq!(next, Next::Wait);
    l.reply("Next problem.").unwrap();
    assert!(last_user_text(&l).contains("easy"));

    // Second tries on what was missed finish the review.
    l.apply(&v, problem("e", &[slope, accel]), today());
    hand_in(&mut l, &v, "solved", &[]);
    assert!(last_user_text(&l).contains("That was everything"));
    assert!(l.review_left().is_empty());

    // It survives a save, and scrapping it takes every review back.
    v.save_lesson(&l).unwrap();
    v.log_lesson(&l, today()).unwrap();
    let log = fs::read_to_string(v.app_dir().join(LESSONS_LOG)).unwrap();
    assert!(log.contains("\"topic\":\"Math\"") && log.contains("\"topic\":\"Physics/Motion\""));
    v.scrap_lesson(&l.note).unwrap();
    assert!(v.idea_schedules().is_empty());
}
