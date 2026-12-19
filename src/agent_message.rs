//! Workbench Agent messages. The Codex queue carries text, so the wire
//! envelope is projected as a JSON header followed by the Markdown body.
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub(crate) const VERSION: u8 = 1;
const HEADER: &str = "[Workbench message] ";

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Role {
    Inbox,
    Owner,
    Executor,
    Agent,
    Operator,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Sender {
    pub role: Role,
    pub title: String,
    #[serde(flatten)]
    pub address: Address,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
}

impl Sender {
    pub(crate) fn workbench() -> Self {
        Self {
            role: Role::Operator,
            title: "Workbench".into(),
            address: Address::default(),
            pane: None,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Address {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<Uuid>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct TaskRef {
    pub id: u64,
    pub revision: u64,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub(crate) enum Content {
    #[serde(rename = "direction.assigned")]
    DirectionAssigned,
    #[serde(rename = "direction.launch-assigned")]
    DirectionLaunchAssigned {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    #[serde(rename = "direction.reported")]
    DirectionReported,
    #[serde(rename = "agent.handoff")]
    AgentHandoff { title: String },
    #[serde(rename = "executor.handoff")]
    ExecutorHandoff {
        #[serde(rename = "taskId", default, skip_serializing_if = "Option::is_none")]
        task_id: Option<u64>,
    },
    #[serde(rename = "manager.ticket")]
    ManagerTicket,
    #[serde(rename = "lifecycle.ready")]
    LifecycleReady,
    #[serde(rename = "rules.version")]
    RulesVersion { digest: String },
    #[serde(rename = "task.assigned")]
    TaskAssigned { task: TaskRef },
    #[serde(rename = "task.updated")]
    TaskUpdated { task: TaskRef },
    #[serde(rename = "task.retirement-requested")]
    TaskRetirementRequested { task: TaskRef },
    #[serde(rename = "confirmation.resolved")]
    ConfirmationResolved {
        confirmation: Uuid,
        title: String,
        question: String,
        #[serde(rename = "taskId", default, skip_serializing_if = "Option::is_none")]
        task_id: Option<u64>,
    },
}

impl Content {
    pub(crate) fn task(&self) -> Option<&TaskRef> {
        match self {
            Self::TaskAssigned { task }
            | Self::TaskUpdated { task }
            | Self::TaskRetirementRequested { task } => Some(task),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Header {
    pub version: u8,
    pub id: String,
    pub sender: Sender,
    pub recipient: Address,
    #[serde(flatten)]
    pub content: Content,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Envelope {
    #[serde(flatten)]
    pub header: Header,
    pub body: String,
}

impl Envelope {
    pub(crate) fn ready(
        recipient: Address,
        instruction: &str,
        body: &str,
    ) -> Result<String, String> {
        Self::new(
            Uuid::new_v4(),
            Sender::workbench(),
            recipient,
            Content::LifecycleReady,
            body.to_owned(),
            Some(instruction.to_owned()),
        )
        .text()
    }

    pub(crate) fn new(
        id: impl ToString,
        sender: Sender,
        recipient: Address,
        content: Content,
        body: String,
        instruction: Option<String>,
    ) -> Self {
        Self {
            header: Header {
                version: VERSION,
                id: id.to_string(),
                sender,
                recipient,
                content,
                instruction,
            },
            body,
        }
    }

    fn text_for(&self, thread: Option<Uuid>) -> Result<String, String> {
        if self.header.version != VERSION
            || thread.is_some_and(|thread| {
                self.header
                    .recipient
                    .thread
                    .is_some_and(|expected| expected != thread)
            })
            || self.body.trim().is_empty()
            || self.body.contains('\0')
        {
            return Err("invalid Workbench Agent message".into());
        }
        let mut header = self.header.clone();
        if thread.is_some() {
            header.recipient.thread = thread;
        }
        let header = serde_json::to_string(&header).map_err(|error| error.to_string())?;
        Ok(format!("{HEADER}{header}\n{}", self.body))
    }

    pub(crate) fn text(&self) -> Result<String, String> {
        self.text_for(None)
    }

    pub(crate) fn queue_text(&self, thread: Uuid) -> Result<String, String> {
        self.text_for(Some(thread))
    }

    pub(crate) fn queue(
        &self,
        paths: &crate::paths::Paths,
        server: &crate::server::ServerIdentity,
        thread: Uuid,
    ) -> Result<(), String> {
        crate::direction::queue_verified(
            paths,
            server,
            thread,
            &self.queue_text(thread)?,
            Some(&self.header.id),
        )
    }
}

pub fn format_agent_handoff(
    title: String,
    instruction: String,
    body: String,
) -> Result<String, String> {
    Envelope::new(
        Uuid::new_v4(),
        Sender::workbench(),
        Address::default(),
        Content::AgentHandoff { title },
        body,
        Some(instruction),
    )
    .text()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_projection_binds_thread_and_preserves_markdown_and_metadata() {
        let title = "中文 \"title\" \\path\t\r\n[Workbench message] {}\n";
        let body = "[Example]\n\nverification\n";
        let thread = Uuid::new_v4();
        let id = Uuid::new_v4();
        let envelope = Envelope::new(
            id,
            Sender {
                role: Role::Executor,
                title: title.into(),
                address: Address::default(),
                pane: Some("%123".into()),
            },
            Address {
                thread: Some(thread),
                ..Address::default()
            },
            Content::DirectionReported,
            body.into(),
            None,
        );
        let wire = serde_json::to_string(&envelope).unwrap();
        let envelope: Envelope = serde_json::from_str(&wire).unwrap();
        let projection = envelope.queue_text(thread).unwrap();
        let (header, markdown) = projection.split_once('\n').unwrap();
        let header: Header = serde_json::from_str(header.strip_prefix(HEADER).unwrap()).unwrap();
        assert_eq!(header.version, VERSION);
        assert_eq!(header.id, id.to_string());
        assert_eq!(header.sender.title, title);
        assert_eq!(header.recipient.thread, Some(thread));
        assert_eq!(markdown, body);
        assert!(envelope.queue_text(Uuid::new_v4()).is_err());
    }
}
