use super::*;
use crate::direction::{ContinuationTarget, ProfileCheck};

#[derive(Clone, Debug, clap::Args, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    /// Check the original Executor without starting a session or changing the card.
    #[arg(long)]
    pub(super) preview: bool,
    /// Stable request ID. Reuse it and the original revision on retries.
    #[arg(long, required_unless_present = "preview")]
    pub(super) request_id: Option<Uuid>,
    /// The new work only. The card's original assignment is kept as history.
    #[arg(long, required_unless_present = "preview")]
    pub(super) note: Option<String>,
    /// Use this verified idle replacement only when original recovery is unavailable.
    #[arg(long, requires = "fallback_thread", conflicts_with = "preview")]
    pub(super) fallback_pane: Option<String>,
    /// Verified thread in the replacement pane (from kanban executors).
    #[arg(long, requires = "fallback_pane")]
    pub(super) fallback_thread: Option<Uuid>,
}

impl Choice {
    fn validated(mut self) -> Result<Self, String> {
        if self.fallback_pane.is_some() != self.fallback_thread.is_some()
            || self.preview && self.fallback_pane.is_some()
        {
            return Err(
                "A fallback requires its pane and verified thread on a confirmed request.".into(),
            );
        }
        if !self.preview && (self.note.is_none() || self.request_id.is_none()) {
            return Err("Supply a stable request ID and the new follow-up instruction.".into());
        }
        self.note = self
            .note
            .map(|note| text(&note, 6000, "a follow-up instruction"))
            .transpose()?;
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Outcome {
    Reused,
    Recovered,
    Replacement,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    revision: u64,
    choice: Choice,
    executor: Executor,
    outcome: Outcome,
    notice: Uuid,
    pane: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    actual: Option<routing::Profile>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Observation {
    original: Option<ContinuationTarget>,
    replacement: Option<Executor>,
    replacement_profile: Option<routing::Profile>,
}

pub(super) struct Intake {
    pub title: String,
    pub description: Option<String>,
    pub request_id: Option<Uuid>,
    pub preview: bool,
    pub separate: bool,
}

fn intake_source(actor: &Actor, request: Uuid) -> Option<String> {
    Some(format!(
        "owner/{}/{}/intake/{request}",
        actor.node.as_deref().unwrap_or("local"),
        actor.direction?
    ))
}

fn claim_request(
    paths: &Paths,
    actor: &Actor,
    request: Uuid,
    task: Option<u64>,
) -> Result<(), String> {
    let direction = actor.direction.expect("checked direction Owner");
    let path = paths
        .state_dir
        .join("kanban")
        .join("intake-requests")
        .join(direction.to_string())
        .join(format!("{request}.json"));
    state_file::update(
        &path,
        |claimed: &mut Option<(Option<String>, Option<u64>)>| {
            let intended = (actor.node.clone(), task);
            if claimed.as_ref().is_some_and(|prior| *prior != intended) {
                return Err(
                    "This intake request ID already belongs to another decision in this direction."
                        .into(),
                );
            }
            *claimed = Some(intended);
            Ok(())
        },
    )
}

pub(super) fn normalized_title(title: &str) -> String {
    title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn matching_terms(input: &str) -> BTreeSet<String> {
    const GENERIC: &[&str] = &[
        "about",
        "acceptance",
        "accepted",
        "after",
        "before",
        "change",
        "could",
        "from",
        "into",
        "only",
        "please",
        "result",
        "should",
        "task",
        "that",
        "this",
        "update",
        "verified",
        "verify",
        "with",
        "work",
        "would",
        "用户",
        "任务",
        "需求",
        "需要",
        "要求",
        "继续",
        "可以",
        "更新",
        "完成",
        "检查",
        "验收",
    ];
    let mut terms = BTreeSet::new();
    for word in input.split(|ch: char| !ch.is_alphanumeric()) {
        if word.is_ascii() {
            if word.len() >= 4 || word.len() >= 2 && word.bytes().any(|byte| byte.is_ascii_digit())
            {
                terms.insert(word.to_lowercase());
            }
        } else {
            let characters: Vec<_> = word.to_lowercase().chars().collect();
            terms.extend(characters.windows(2).map(|pair| pair.iter().collect()));
        }
    }
    terms.retain(|term| !GENERIC.contains(&term.as_str()));
    terms
}

fn matching_keywords(input: &str, query: &BTreeSet<String>) -> BTreeSet<String> {
    matching_terms(input).intersection(query).cloned().collect()
}

struct Candidate<'a> {
    task: &'a Task,
    same_title: bool,
    score: usize,
    keywords: BTreeSet<String>,
    fields: Vec<&'static str>,
    history_preview: Option<&'a str>,
}

fn evaluate<'a>(task: &'a Task, title: &str, query: &BTreeSet<String>) -> Option<Candidate<'a>> {
    let same_title = normalized_title(&task.title) == title;
    let title_hits = matching_keywords(&task.title, query);
    let description_hits = matching_keywords(&task.description, query);
    let mut history_hits = BTreeSet::new();
    let mut history_preview = None;
    for note in task
        .history
        .iter()
        .rev()
        .filter_map(|event| event.note.as_deref())
    {
        let hit = matching_keywords(note, query);
        if !hit.is_empty() {
            history_preview.get_or_insert(note);
            history_hits.extend(hit);
        }
    }
    let score = title_hits.len() * 4 + description_hits.len() * 3 + history_hits.len() * 2;
    let mut fields = Vec::new();
    if same_title || !title_hits.is_empty() {
        fields.push("title");
    }
    if !description_hits.is_empty() {
        fields.push("description");
    }
    if !history_hits.is_empty() {
        fields.push("history");
    }
    let mut keywords = title_hits;
    keywords.extend(description_hits);
    keywords.extend(history_hits);
    (same_title || keywords.len() >= 2).then_some(Candidate {
        task,
        same_title,
        score,
        keywords,
        fields,
        history_preview,
    })
}

pub(super) fn intake(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    actor: &Actor,
    paired_owner: Option<Owner>,
    request: Intake,
) -> Result<Value, String> {
    let direction = actor
        .direction
        .filter(|_| actor.role == ActorRole::Owner)
        .ok_or("Only a direction Owner can accept new work into its task history.")?;
    let title = text(&request.title, 240, "an intake title")?;
    let description = request
        .description
        .map(|value| text(&value, 6000, "goal and acceptance criteria"))
        .transpose()?;
    if request.separate && request.preview {
        return Err("Use separate after reviewing the candidate tasks.".into());
    }
    if !request.preview && (request.request_id.is_none() || description.is_none()) {
        return Err("Supply a stable request ID, goal, and acceptance criteria.".into());
    }
    let path = board_path(paths);
    // Keep history search and card creation ordered across concurrent Owner
    // requests, including when the board lives on a paired gateway.
    let _lock = if request.preview {
        None
    } else {
        Some(state_file::lock(
            &paths
                .state_dir
                .join("kanban")
                .join(format!("intake-{direction}.lock")),
        )?)
    };
    let board: State = state_file::read(&path)?;
    if let Some(source) = request
        .request_id
        .and_then(|request_id| intake_source(actor, request_id))
    {
        if let Some(prior) = board
            .tasks
            .values()
            .find(|task| task.source.as_ref() == Some(&source) && task.primary(actor))
        {
            if prior.title != title
                || description
                    .as_deref()
                    .is_some_and(|text| text != prior.description)
            {
                return Err("This intake request ID already belongs to different inputs.".into());
            }
            return Ok(
                json!({"status": "existing-card", "id": prior.id, "revision": prior.revision, "state": prior.state}),
            );
        }
        if board.tasks.values().any(|task| {
            task.primary(actor)
                && task
                    .continuations
                    .iter()
                    .any(|receipt| receipt.choice.request_id == request.request_id)
        }) {
            return Err(
                "This request already continues a card. Retry with the original task and revision."
                    .into(),
            );
        }
    }
    if !request.separate {
        let normalized = normalized_title(&title);
        let mut terms = matching_terms(&normalized);
        if let Some(description) = &description {
            terms.extend(matching_terms(description));
        }
        let mut candidates: Vec<_> = board
            .tasks
            .values()
            .filter(|task| task.primary(actor))
            .filter_map(|task| evaluate(task, &normalized, &terms))
            .collect();
        candidates.sort_unstable_by_key(|candidate| {
            std::cmp::Reverse((candidate.same_title, candidate.score, candidate.task.id))
        });
        if let Some(first) = candidates.first() {
            let preferred = (first.same_title
                && candidates
                    .iter()
                    .skip(1)
                    .all(|candidate| !candidate.same_title))
            .then(|| json!({"id": first.task.id, "revision": first.task.revision}));
            let total = candidates.len();
            let candidates = candidates.iter().take(12).map(|candidate| {
                let task = candidate.task;
                let label = if candidate.same_title { "same-title" }
                    else if candidate.fields == ["title"] { "shared-title-terms" }
                    else { "shared-task-content" };
                json!({
                    "id": task.id, "revision": task.revision, "title": task.title, "state": task.state,
                    "executor": task.executor, "preview": card_preview(&task.description),
                    "match": label, "matchedFields": candidate.fields,
                    "keywords": candidate.keywords.iter().take(12).collect::<Vec<_>>(),
                    "historyPreview": candidate.history_preview.map(card_preview),
                })
            }).collect::<Vec<_>>();
            return Ok(
                json!({"status": "review-history", "candidates": candidates, "total": total, "preferred": preferred}),
            );
        }
    }
    if request.preview {
        return Ok(json!({"status": "new-task", "candidates": []}));
    }
    let mut owner = if actor.node.is_none() {
        shared::local_owner(server.ok_or("Select the Workbench direction.")?, direction)?
    } else {
        paired_owner
            .filter(|owner| owner.direction == direction && owner.node == actor.node)
            .ok_or("Reconnect the Owner's paired node before creating a card.")?
    };
    owner.session.clear();
    let id = request.request_id.expect("checked intake request ID");
    claim_request(paths, actor, id, None)?;
    let task = create_task_checked(
        &path,
        actor,
        &title,
        &description.expect("checked intake scope"),
        Some(format!("intake/{id}")),
        Some((owner, None)),
        !request.separate,
    )?;
    Ok(json!({"status": "created", "id": task.id, "revision": task.revision, "state": task.state}))
}

pub(super) fn search(
    board: &State,
    actor: &Actor,
    query: &str,
    before: Option<u64>,
) -> Result<Value, String> {
    let query = text(query, 240, "a task search query")?.to_lowercase();
    let terms: Vec<_> = query.split_whitespace().collect();
    let mut hits: Vec<_> = board
        .tasks
        .values()
        .rev()
        .filter(|task| task.visible(actor) && before.is_none_or(|id| task.id < id))
        .filter_map(|task| {
            let title = task.title.to_lowercase();
            let description = task.description.to_lowercase();
            let source = task.source.as_deref().unwrap_or_default().to_lowercase();
            let id = task.id.to_string();
            let notes = task
                .history
                .iter()
                .rev()
                .filter_map(|event| event.note.as_deref())
                .map(|note| (note, note.to_lowercase()))
                .collect::<Vec<_>>();
            let matched = terms.iter().all(|term| {
                title.contains(term)
                    || description.contains(term)
                    || source.contains(term)
                    || term.trim_start_matches('#') == id
                    || notes.iter().any(|(_, note)| note.contains(term))
            });
            matched.then(|| {
                (
                    task,
                    notes
                        .iter()
                        .find(|(_, note)| terms.iter().any(|term| note.contains(term)))
                        .map(|(note, _)| card_preview(note)),
                )
            })
        })
        .take(51)
        .collect();
    let more = hits.len() > 50;
    hits.truncate(50);
    let next = more.then(|| hits.last().expect("populated search page").0.id);
    Ok(
        json!({ "tasks": hits.into_iter().map(|(task, history)| json!({
        "id": task.id, "revision": task.revision, "title": task.title, "state": task.state,
        "executor": task.executor, "owner": task.owner, "preview": card_preview(&task.description),
        "historyPreview": history,
    })).collect::<Vec<_>>(), "next": next }),
    )
}

fn read_task<'a>(board: &'a State, actor: &Actor, id: u64) -> Result<&'a Task, String> {
    board
        .tasks
        .get(&id)
        .filter(|task| task.primary(actor))
        .ok_or("Only this task's current direction Owner can continue it.".into())
}

fn recorded<'a>(
    task: &'a Task,
    revision: u64,
    choice: &Choice,
) -> Result<Option<&'a Receipt>, String> {
    let receipt = (!choice.preview)
        .then_some(choice.request_id)
        .flatten()
        .and_then(|id| {
            task.continuations
                .iter()
                .find(|receipt| receipt.choice.request_id == Some(id))
        });
    if let Some(receipt) = receipt
        && (receipt.revision != revision || receipt.choice != *choice)
    {
        return Err("This continuation request ID already belongs to different inputs.".into());
    }
    Ok(receipt)
}

fn check_task(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    board: &State,
    task: &Task,
    revision: u64,
) -> Result<(), String> {
    if task.state == Status::Backlog {
        return Err("Assign the task to its direction before continuing it.".into());
    }
    if task.revision != revision {
        return Err(
            "Task changed. Read its current revision before starting a different follow-up.".into(),
        );
    }
    if task.retirement_pending()
        || task
            .pending_notices()
            .any(|notice| notice.to == Destination::WindowSubagent)
    {
        return Err("This task has an undelivered Executor notice or pending retirement. Settle it before continuing.".into());
    }
    if let Some(executor) = &task.executor
        && shared::has_pending_executor_handoff(paths, board, task.id, executor.thread)?
    {
        return Err("This Executor has a pending handoff. Complete it before continuing.".into());
    }
    if let Some(server) = server
        && crate::confirmations::Board::new(paths, server).has_open_task_confirmation(task.id)?
    {
        return Err("Resolve or skip this task's open confirmations and finish their delivery before continuing.".into());
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct Intent {
    revision: u64,
    request_id: Uuid,
    note: String,
}

const RECOVERY_WINDOW_MS: u64 = 120_000;

// A request prepared by this version can advance when its original terminal
// becomes ready, even after the submitting command has returned.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pending {
    task: u64,
    revision: u64,
    actor: Actor,
    choice: Choice,
    executor: Executor,
    pane: Option<String>,
    expires_at: u64,
}

fn pending_path(paths: &Paths, server: &ServerIdentity) -> std::path::PathBuf {
    paths
        .state_dir
        .join("kanban")
        .join(format!("continuations-{}.json", server.key))
}

pub(super) fn pending_for(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
) -> Result<bool, String> {
    let jobs: BTreeMap<u64, Pending> = state_file::read(&pending_path(paths, server))?;
    Ok(jobs.values().any(|job| job.executor.thread == thread))
}

fn remember_pane(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    task: &Task,
    executor: &Executor,
    actor: &Actor,
    choice: &Choice,
    pane: &str,
) -> Result<(), String> {
    let Some(server) = server.filter(|_| !choice.preview) else {
        return Ok(());
    };
    let path = pending_path(paths, server);
    let time = now();
    let matches = |job: &Pending| {
        job.revision == task.revision
            && job.choice.request_id == choice.request_id
            && job.pane.as_deref() == Some(pane)
            && job.expires_at > time
    };
    if state_file::read::<BTreeMap<u64, Pending>>(&path)?
        .get(&task.id)
        .is_some_and(matches)
    {
        return Ok(());
    }
    state_file::update(&path, |jobs: &mut BTreeMap<u64, Pending>| {
        jobs.insert(
            task.id,
            Pending {
                task: task.id,
                revision: task.revision,
                actor: actor.clone(),
                choice: choice.clone(),
                executor: executor.clone(),
                pane: Some(pane.to_owned()),
                expires_at: time + RECOVERY_WINDOW_MS,
            },
        );
        Ok(())
    })
}

fn forget(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    task: u64,
    request: Option<Uuid>,
    expires_at: Option<u64>,
) -> Result<(), String> {
    let Some(server) = server else {
        return Ok(());
    };
    let path = pending_path(paths, server);
    let matches = |job: &Pending| {
        job.choice.request_id == request && expires_at.is_none_or(|time| job.expires_at == time)
    };
    if state_file::read::<BTreeMap<u64, Pending>>(&path)?
        .get(&task)
        .is_some_and(matches)
    {
        state_file::update(&path, |jobs: &mut BTreeMap<u64, Pending>| {
            if jobs.get(&task).is_some_and(matches) {
                jobs.remove(&task);
            }
            Ok(())
        })?;
    }
    Ok(())
}

pub(super) fn pending(
    paths: &Paths,
    server: &ServerIdentity,
    paired: bool,
) -> Result<Vec<Pending>, String> {
    let jobs: BTreeMap<u64, Pending> = state_file::read(&pending_path(paths, server))?;
    if jobs.is_empty() {
        return Ok(Vec::new());
    }
    let board: State = state_file::read(&board_path(paths))?;
    let mut active = Vec::new();
    for job in jobs.into_values() {
        if paired != (job.actor.node.is_some() || job.executor.node.is_some()) {
            continue;
        }
        let Some(task) = board
            .tasks
            .get(&job.task)
            .filter(|task| task.primary(&job.actor))
        else {
            forget(
                paths,
                Some(server),
                job.task,
                job.choice.request_id,
                Some(job.expires_at),
            )?;
            continue;
        };
        if let Some(receipt) = task
            .continuations
            .iter()
            .find(|receipt| receipt.choice.request_id == job.choice.request_id)
        {
            // Paired outbox delivery is already handled by the gateway pump.
            if paired
                || receipt.choice != job.choice
                || !task
                    .pending_notices()
                    .any(|notice| notice.key == Some(receipt.notice))
            {
                forget(
                    paths,
                    Some(server),
                    job.task,
                    job.choice.request_id,
                    Some(job.expires_at),
                )?;
                continue;
            }
        } else if job.pane.is_none()
            || task.revision != job.revision
            || task.executor.as_ref() != Some(&job.executor)
            || job.expires_at <= now()
        {
            forget(
                paths,
                Some(server),
                job.task,
                job.choice.request_id,
                Some(job.expires_at),
            )?;
            continue;
        }
        active.push(job);
    }
    Ok(active)
}

pub(super) fn advance_local(paths: &Paths, server: &ServerIdentity) -> Result<(), String> {
    for job in pending(paths, server, false)? {
        let result = (|| {
            let board: State = state_file::read(&board_path(paths))?;
            let task = read_task(&board, &job.actor, job.task)?;
            let observation = if recorded(task, job.revision, &job.choice)?.is_some() {
                None
            } else {
                if check_task(paths, Some(server), &board, task, job.revision).is_err() {
                    return Ok(());
                }
                let owner = task.owner.as_ref().expect("authorized task Owner");
                let settings = shared::executor_defaults(paths, &job.actor, None)?;
                let profile = profile_check(task, &settings);
                let target = direction::continue_executor(
                    paths,
                    server,
                    &job.executor,
                    job.executor.direction.unwrap_or(owner.direction),
                    None,
                    false,
                    profile.as_ref(),
                )?;
                match &target {
                    ContinuationTarget::Ready {
                        pane,
                        resumed: true,
                        ..
                    } if job.expires_at > now() && job.pane.as_ref() == Some(pane) => {}
                    ContinuationTarget::Unavailable { .. } => {
                        return forget(
                            paths,
                            Some(server),
                            job.task,
                            job.choice.request_id,
                            Some(job.expires_at),
                        );
                    }
                    _ => return Ok(()),
                }
                Some(Observation {
                    original: Some(target),
                    replacement: None,
                    replacement_profile: None,
                })
            };
            run(
                paths,
                Some(server),
                &job.actor,
                job.task,
                job.revision,
                job.choice,
                observation,
                None,
            )?;
            Ok::<(), String>(())
        })();
        if let Err(error) = result {
            eprintln!("tmux-agent-workbench: task {} follow-up: {error}", job.task);
        }
    }
    Ok(())
}

fn reserve(
    paths: &Paths,
    actor: &Actor,
    task: u64,
    revision: u64,
    choice: &Choice,
) -> Result<(), String> {
    if choice.preview {
        return Ok(());
    }
    let request_id = choice.request_id.expect("validated request ID");
    claim_request(paths, actor, request_id, Some(task))?;
    let note = choice.note.as_deref().expect("validated instruction");
    let path = paths
        .state_dir
        .join("kanban")
        .join("continuation-intents")
        .join(format!("{task}.json"));
    state_file::update(&path, |intent: &mut Option<Intent>| {
        if let Some(previous) = intent
            .as_ref()
            .filter(|previous| previous.revision == revision)
        {
            if previous.request_id != request_id || previous.note != note {
                return Err("A different follow-up is already prepared for this revision. Retry the original request and instruction; to replace an uncommitted follow-up, record the decision on the card and use its new revision.".into());
            }
        } else {
            *intent = Some(Intent {
                revision,
                request_id,
                note: note.to_owned(),
            });
        }
        Ok(())
    })
}

fn original(task: &Task, board: &State) -> Option<&'static str> {
    match task.executor.as_ref() {
        None => Some("This card has no historical Executor."),
        Some(executor)
            if board
                .ensure_executor_available(executor, Some(task.id))
                .is_err() =>
        {
            Some("The historical Executor now has another active task.")
        }
        _ => None,
    }
}

fn profile_check(
    task: &Task,
    settings: &direction::executor_defaults::Settings,
) -> Option<ProfileCheck> {
    let dispatch = task.latest_dispatch().filter(|receipt| {
        task.executor
            .as_ref()
            .is_some_and(|executor| executor.thread == receipt.thread)
    });
    (settings.defaults.is_some() || dispatch.is_some_and(|receipt| receipt.plan.require_account))
        .then(|| ProfileCheck {
            expected: dispatch.map(|receipt| receipt.actual.clone()),
        })
}

pub(super) fn authorize_bridge(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    actor: &Actor,
    id: u64,
    revision: u64,
    choice: Choice,
    defaults: Option<&direction::executor_defaults::Settings>,
) -> Result<Value, String> {
    let choice = choice.validated()?;
    let _lock = if choice.preview {
        None
    } else {
        Some(lock_task(paths, id)?)
    };
    let board: State = state_file::read(&board_path(paths))?;
    let task = read_task(&board, actor, id)?;
    if recorded(task, revision, &choice)?.is_some() {
        return Ok(json!({"recorded": true}));
    }
    check_task(paths, server, &board, task, revision)?;
    reserve(paths, actor, id, revision, &choice)?;
    let owner = task.owner.as_ref().expect("authorized task Owner");
    let executor = task
        .executor
        .as_ref()
        .filter(|_| original(task, &board).is_none());
    let direction = task
        .executor
        .as_ref()
        .and_then(|executor| executor.direction)
        .unwrap_or(owner.direction);
    let profile = profile_check(task, &shared::executor_defaults(paths, actor, defaults)?);
    Ok(json!({
        "recorded": false,
        "owner": owner,
        "executor": executor,
        "executorDirection": direction,
        "profile": profile,
    }))
}

fn response(task: &Task, receipt: &Receipt, repeated: bool) -> Value {
    let pending = task
        .pending_notices()
        .any(|notice| notice.key == Some(receipt.notice));
    json!({
        "status": if pending { json!("delivery-pending") } else { json!(receipt.outcome) },
        "outcome": receipt.outcome, "id": task.id, "revision": task.revision, "state": task.state,
        "requestId": receipt.choice.request_id, "executor": receipt.executor, "pane": receipt.pane,
        "fallbackReason": receipt.fallback_reason,
        "actual": receipt.actual,
        "source": receipt.actual.as_ref().map(|_| if matches!(receipt.outcome, Outcome::Replacement) { "explicit" } else { "original" }),
        "repeated": repeated,
        "delivery": task.delivery_status(),
        "deliveryPending": pending,
        "deliveryReason": pending.then_some("The Executor's terminal was verified, but transport has not confirmed delivery. Keep the same request ID and check that terminal and its Workbench version before manually sending anything."),

    })
}

pub(super) fn run(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    actor: &Actor,
    id: u64,
    revision: u64,
    choice: Choice,
    observation: Option<Observation>,
    defaults: Option<&direction::executor_defaults::Settings>,
) -> Result<Value, String> {
    let choice = choice.validated()?;
    let _lock = if choice.preview {
        None
    } else {
        Some(lock_task(paths, id)?)
    };
    let path = board_path(paths);
    let board = state_file::read::<State>(&path)?;
    let task = read_task(&board, actor, id)?;
    if let Some(receipt) = recorded(task, revision, &choice)? {
        let task = dispatch_notice(&path, paths, server, task.clone(), Some(receipt.notice))?;
        return Ok(response(&task, receipt, true));
    }
    check_task(paths, server, &board, task, revision)?;
    reserve(paths, actor, id, revision, &choice)?;
    let owner = task.owner.as_ref().expect("authorized task Owner");
    let profile = profile_check(task, &shared::executor_defaults(paths, actor, defaults)?);
    let server_required = || server.ok_or("Connect to the original Workbench node and retry.");
    let target = if let Some(reason) = original(task, &board) {
        ContinuationTarget::Unavailable {
            reason: reason.into(),
        }
    } else {
        let executor = task.executor.as_ref().expect("original Executor exists");
        let direction = executor.direction.unwrap_or(owner.direction);
        if let Some(verified) = observation
            .as_ref()
            .and_then(|verified| verified.original.as_ref())
        {
            verified.clone()
        } else if executor.node.is_none() && owner.node.is_none() {
            direction::continue_executor(
                paths,
                server_required()?,
                executor,
                direction,
                None,
                !choice.preview,
                profile.as_ref(),
            )?
        } else {
            ContinuationTarget::Waiting { reason: "The original Executor's paired node has not verified its state. Reconnect that node or update Workbench on both nodes and retry.".into() }
        }
    };
    let make_plan = || -> Result<Value, String> {
        Ok(
            json!({ "id": task.id, "revision": task.revision, "state": task.state,
            "executor": task.executor, "target": target }),
        )
    };
    if choice.preview {
        return make_plan();
    }
    if let ContinuationTarget::Starting { pane } = &target {
        let executor = task
            .executor
            .as_ref()
            .expect("recovering original Executor");
        remember_pane(paths, server, task, executor, actor, &choice, pane)?;
        let mut plan = make_plan()?;
        plan["status"] = json!("starting");
        plan["requestId"] = json!(choice.request_id);
        plan["deliveryPending"] = json!(true);
        plan["deliveryReason"] = json!(
            "Waiting for the original Executor's verified session before sending the follow-up."
        );
        return Ok(plan);
    }
    let (mut executor, pane, outcome, fallback_reason, actual) = match target {
        ContinuationTarget::Ready {
            executor,
            pane,
            resumed,
            actual,
        } => {
            if profile.is_some() && actual.is_none() {
                return Err("The paired node did not verify the original Executor's live model and account. Update Workbench and retry.".into());
            }
            let previous = task
                .executor
                .as_ref()
                .ok_or("The task's original Executor changed.")?;
            if previous.thread != executor.thread
                || executor.direction != Some(previous.direction.unwrap_or(owner.direction))
            {
                return Err(
                    "The observed Executor no longer matches the task's assignment.".into(),
                );
            }
            (
                Executor {
                    node: previous.node.clone(),
                    ..executor
                },
                pane,
                if resumed {
                    Outcome::Recovered
                } else {
                    Outcome::Reused
                },
                None,
                actual,
            )
        }
        ContinuationTarget::Unavailable { ref reason } if choice.fallback_pane.is_some() => {
            let pane = choice
                .fallback_pane
                .as_ref()
                .expect("checked fallback pane");
            let thread = choice.fallback_thread.expect("checked fallback thread");
            let executor = if let Some(verified) = observation
                .as_ref()
                .and_then(|verified| verified.replacement.clone())
            {
                verified
            } else if owner.node.is_none() {
                direction::verify_continuation_fallback(
                    paths,
                    server_required()?,
                    owner.direction,
                    pane,
                    thread,
                )?
            } else {
                return Err(
                    "The Owner's node has not verified the replacement pane. Reconnect and retry."
                        .into(),
                );
            };
            if executor.thread != thread
                || executor.direction != Some(owner.direction)
                || task
                    .executor
                    .as_ref()
                    .is_some_and(|old| old.thread == executor.thread)
            {
                return Err(
                    "Choose a different, verified replacement in the task Owner's direction."
                        .into(),
                );
            }
            let actual = if profile.is_some() {
                Some(if owner.node.is_none() {
                    direction::continuation_live_profile(paths, server_required()?, pane, thread)?
                } else {
                    observation.and_then(|verified| verified.replacement_profile)
                        .ok_or("The paired node did not verify the replacement's live model and account.")?
                })
            } else {
                None
            };
            (
                Executor {
                    node: owner.node.clone(),
                    ..executor
                },
                pane.clone(),
                Outcome::Replacement,
                Some(reason.clone()),
                actual,
            )
        }
        ContinuationTarget::Unavailable { .. } => {
            forget(paths, server, id, choice.request_id, None)?;
            return make_plan();
        }
        _ => return make_plan(),
    };
    executor.title = text(&executor.title, 240, "an Executor title")?;
    let activity = super::lock_live_executor(paths, server, Some(&executor))?;
    if let Some(previous) = task.executor.as_ref() {
        // Once this request records a receipt, the local daemon can retry its
        // durable notice if the immediate transport attempt is interrupted.
        remember_pane(paths, server, task, previous, actor, &choice, &pane)?;
    }
    let task = edit(&path, id, revision, Some(&executor), |task| {
        // The Executor may read the card as soon as its queue accepts the
        // envelope. Reserve the work and write the outbox in the same edit.
        if matches!(
            task.state,
            Status::Done | Status::Review | Status::Blocked | Status::Todo
        ) {
            task.state = Status::InProgress;
        }
        let note = choice.note.clone().expect("confirmed follow-up note");
        let previous = task.executor.replace(executor.clone());
        task.record(actor, "continued", Some(note));
        if matches!(outcome, Outcome::Replacement) {
            task.history
                .last_mut()
                .expect("recorded follow-up")
                .previous_executor = previous;
        }
        task.notify(Destination::WindowSubagent, actor, NoticeKind::FollowUp);
        let notice = task
            .delivery
            .as_ref()
            .and_then(|delivery| delivery.key)
            .expect("new follow-up notice");
        task.continuations.push(Receipt {
            revision,
            choice,
            executor: executor.clone(),
            outcome,
            notice,
            pane,
            fallback_reason,
            actual,
        });
        Ok(true)
    })?;
    let receipt = task
        .continuations
        .last()
        .expect("recorded follow-up")
        .clone();
    drop(activity);
    let task = dispatch_notice(&path, paths, server, task, Some(receipt.notice))?;
    Ok(response(&task, &receipt, false))
}

pub(super) fn follow_up(task: &Task, key: Option<Uuid>) -> bool {
    follow_up_pane(task, key).is_some()
}

pub(super) fn follow_up_pane(task: &Task, key: Option<Uuid>) -> Option<&str> {
    task.continuations
        .iter()
        .find(|receipt| Some(receipt.notice) == key)
        .map(|receipt| receipt.pane.as_str())
}
