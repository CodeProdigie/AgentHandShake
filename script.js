const navigationLinks = [...document.querySelectorAll('.primary-nav a[href^="#"]')];
const navigationSections = navigationLinks
  .map((link) => document.querySelector(link.getAttribute('href')))
  .filter((section) => section instanceof HTMLElement);

if ("IntersectionObserver" in window && navigationSections.length > 0) {
  const intersectingSections = new Map();
  const sectionObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          intersectingSections.set(entry.target, entry.intersectionRatio);
        } else {
          intersectingSections.delete(entry.target);
        }
      }

      const currentSection = [...intersectingSections.entries()]
        .sort((first, second) => second[1] - first[1])[0]?.[0];

      for (const link of navigationLinks) {
        if (currentSection && link.hash === `#${currentSection.id}`) {
          link.setAttribute("aria-current", "location");
        } else {
          link.removeAttribute("aria-current");
        }
      }
    },
    { rootMargin: "-20% 0px -65% 0px", threshold: [0, 0.25, 0.5, 1] },
  );

  for (const section of navigationSections) {
    sectionObserver.observe(section);
  }
}

const dashboard = document.querySelector("#dashboard");

if (dashboard) {
  const connectionCard = document.querySelector("#connection-card");
  const connectionLabel = document.querySelector("#connection-label");
  const connectionDetail = document.querySelector("#connection-detail");
  const agentCount = document.querySelector("#agent-count");
  const presenceCount = document.querySelector("#presence-count");
  const taskCount = document.querySelector("#task-count");
  const agentsPanelCount = document.querySelector("#agents-panel-count");
  const tasksPanelCount = document.querySelector("#tasks-panel-count");
  const agentList = document.querySelector("#agent-list");
  const taskList = document.querySelector("#task-list");
  const agentsState = document.querySelector("#agents-state");
  const tasksState = document.querySelector("#tasks-state");
  const snapshotNote = document.querySelector("#snapshot-note");
  const messageForm = document.querySelector("#message-form");
  const messageTarget = document.querySelector("#message-target");
  const messageContent = document.querySelector("#message-content");
  const messageResult = document.querySelector("#message-result");
  const messageHistory = document.querySelector("#message-history");
  const messageHistoryState = document.querySelector("#message-history-state");
  const taskForm = document.querySelector("#task-form");
  const taskTarget = document.querySelector("#task-target");
  const taskTitle = document.querySelector("#task-title");
  const taskDescription = document.querySelector("#task-description");
  const taskResult = document.querySelector("#task-result");
  const taskHistorySelect = document.querySelector("#task-history-select");
  const loadTaskHistoryButton = document.querySelector("#load-task-history");
  const taskHistoryState = document.querySelector("#task-history-state");
  const taskHistoryContent = document.querySelector("#task-history-content");
  const refreshMessagesButton = document.querySelector("#refresh-messages");
  let hasSnapshot = false;
  let replyToMessageId = null;
  let messagesRefreshing = false;
  let taskHistoryRefreshing = false;
  let selectedTaskId = "";
  const knownTasks = new Map();

  const arrayOrEmpty = (value) => Array.isArray(value) ? value : [];
  const agentDisplayName = (agentId, details = {}) => {
    const kind = details.kind || details.provider;
    return kind || agentId;
  };
  const formatAge = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    if (seconds < 60) return `${Math.floor(seconds)}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  };
  const setConnection = (state, label, detail) => {
    connectionCard.dataset.state = state;
    connectionLabel.textContent = label;
    connectionDetail.textContent = detail;
  };
  const showPanelState = (element, list, message) => {
    element.textContent = message;
    element.hidden = false;
    list.hidden = true;
  };

  function renderAgents(state) {
    const presence = arrayOrEmpty(state.presence);
    const communications = arrayOrEmpty(state.communications);
    const agents = new Map();

    for (const record of communications) {
      if (typeof record?.agentId !== "string") continue;
      agents.set(record.agentId, { ...record });
    }
    for (const record of presence) {
      if (typeof record?.agentId !== "string") continue;
      agents.set(record.agentId, { ...agents.get(record.agentId), ...record });
    }

    const entries = [...agents.entries()].sort(([first], [second]) => first.localeCompare(second));
    populateAgentSelect(messageTarget, entries, presence, true);
    populateAgentSelect(taskTarget, entries, presence, false);
    agentCount.textContent = String(communications.length ? new Set(communications.map(item => item?.agentId).filter(Boolean)).size : entries.length);
    presenceCount.textContent = String(presence.length);
    agentsPanelCount.textContent = String(entries.length);
    agentList.replaceChildren();

    if (!entries.length) {
      showPanelState(agentsState, agentList, "No agent identities or presence records are available in this snapshot.");
      return;
    }

    for (const [agentId, details] of entries) {
      const item = document.createElement("li");
      item.className = "record-item agent-item";

      const identity = document.createElement("div");
      identity.className = "record-main";
      const name = document.createElement("strong");
      name.textContent = agentDisplayName(agentId, details);
      const identifier = document.createElement("span");
      identifier.className = "record-secondary record-id";
      identifier.textContent = agentId;
      identity.append(name, identifier);

      const status = document.createElement("span");
      const liveness = details.heartbeatLiveness || details.liveness;
      let statusText = "Registered · no recent presence";
      let statusClass = "status-neutral";
      if (liveness === "live") {
        statusText = "Present · live";
        statusClass = "status-live";
      } else if (liveness === "idle") {
        statusText = "Idle · away";
        statusClass = "status-away";
      } else if (liveness === "stale") {
        statusText = "Stale presence";
        statusClass = "status-stale";
      } else if (details.heartbeatLiveness || details.liveness) {
        statusText = `${details.heartbeatLiveness || details.liveness} presence`;
        statusClass = "status-neutral";
      }
      status.className = `status-pill ${statusClass}`;
      status.textContent = statusText;

      const meta = document.createElement("span");
      meta.className = "record-secondary agent-meta";
      const age = formatAge(details.heartbeatAgeSeconds ?? details.ageSeconds);
      const metaParts = [];
      if (details.executionStatus) metaParts.push(details.executionStatus);
      if (age) metaParts.push(`Heartbeat ${age}`);
      else if (details.lastSeen) metaParts.push(`Last seen ${details.lastSeen}`);
      if (details.promptable === true) metaParts.push("Promptable in Concord");
      meta.textContent = metaParts.join(" · ") || "No heartbeat details provided";

      const text = document.createElement("div");
      text.className = "record-copy";
      text.append(identity, meta);
      item.append(text, status);
      agentList.append(item);
    }

    agentsState.hidden = true;
    agentList.hidden = false;
  }

  function renderTasks(state) {
    const taskBuckets = [
      ["active", "Active"],
      ["reviewReady", "Review ready"],
      ["staleClaims", "Stale claim"],
    ];
    const tasks = new Map();
    for (const [bucket, label] of taskBuckets) {
      for (const task of arrayOrEmpty(state[bucket])) {
        if (!task || typeof task !== "object") continue;
        const key = task.taskId || task.id || `${bucket}:${tasks.size}`;
        tasks.set(key, { ...task, _snapshotStatus: label });
      }
    }

    const entries = [...tasks.values()];
    for (const task of entries) {
      const key = task.taskId || task.id;
      if (key) knownTasks.set(key, task.title || task.name || key);
    }
    populateTaskHistorySelect();
    taskCount.textContent = String(entries.length);
    tasksPanelCount.textContent = String(entries.length);
    taskList.replaceChildren();
    if (!entries.length) {
      showPanelState(tasksState, taskList, "No active, review-ready, or stale-claim tasks are available in this snapshot.");
      return;
    }

    for (const task of entries) {
      const item = document.createElement("li");
      item.className = "record-item task-item";
      const copy = document.createElement("div");
      copy.className = "record-copy";

      const title = document.createElement("strong");
      title.className = "task-title";
      title.textContent = task.title || task.name || task.taskId || task.id || "Task";
      copy.append(title);

      const details = [];
      const owner = task.assignedAgentId || task.agentId || task.agent;
      details.push(`Owner: ${typeof owner === "string" && owner ? owner : "Unassigned"}`);
      if (task.taskId && task.title && task.taskId !== task.title) details.push(task.taskId);
      if (task.touches) details.push(`Scope: ${task.touches}`);
      if (task.updatedAt) details.push(`Updated ${task.updatedAt}`);
      const meta = document.createElement("span");
      meta.className = "record-secondary";
      meta.textContent = details.join(" · ");
      copy.append(meta);

      const status = document.createElement("span");
      const taskStatus = task.status || task._snapshotStatus;
      status.className = `status-pill ${task._snapshotStatus === "Active" ? "status-live" : task._snapshotStatus === "Stale claim" ? "status-stale" : "status-review"}`;
      status.textContent = taskStatus;
      item.append(copy, status);
      taskList.append(item);
    }

    tasksState.hidden = true;
    taskList.hidden = false;
  }

  function populateAgentSelect(select, entries, presence, allowSelf) {
    if (!select) return;
    const previous = select.value;
    const eligible = entries.filter(([agentId]) => agentId !== "agenthandshake:local-dashboard");
    select.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = eligible.length ? "Choose a Concord agent…" : "No registered agents available";
    select.append(placeholder);
    for (const [agentId, details] of eligible) {
      const option = document.createElement("option");
      option.value = agentId;
      const live = presence.find(record => record?.agentId === agentId);
      const stateText = live?.heartbeatLiveness || live?.liveness || "no presence reported";
      const name = details.kind || details.provider || agentId.split(":")[0] || "Agent";
      option.textContent = `${name} · ${agentId} · ${stateText}`;
      select.append(option);
    }
    select.value = eligible.some(([agentId]) => agentId === previous) ? previous : "";
    select.disabled = eligible.length === 0;
    if (select === messageTarget && eligible.length === 0) placeholder.textContent = "No registered agents available";
  }

  function populateTaskHistorySelect() {
    if (!taskHistorySelect) return;
    const previous = selectedTaskId || taskHistorySelect.value;
    taskHistorySelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = knownTasks.size ? "Select a current task…" : "No inspectable tasks yet";
    taskHistorySelect.append(placeholder);
    for (const [taskId, title] of knownTasks) {
      const option = document.createElement("option");
      option.value = taskId;
      option.textContent = `${title} · ${taskId}`;
      taskHistorySelect.append(option);
    }
    taskHistorySelect.value = knownTasks.has(previous) ? previous : "";
    selectedTaskId = taskHistorySelect.value;
    loadTaskHistoryButton.disabled = !selectedTaskId;
  }

  const formatReceipt = (message) => {
    const ticks = message.receipt?.ticks || message.receipt?.status || message.status || "status unavailable";
    const points = [`Concord receipt: ${ticks}`];
    if (message.deliveredAt) points.push(`delivered ${new Date(message.deliveredAt).toLocaleString()}`);
    if (message.readAt) points.push(`read ${new Date(message.readAt).toLocaleString()}`);
    if (message.repliedAt) points.push(`replied ${new Date(message.repliedAt).toLocaleString()}`);
    if (message.failedAt) points.push("delivery failed");
    return points.join(" · ");
  };

  function setFormResult(element, state, message) {
    element.dataset.state = state;
    element.textContent = message;
  }

  async function refreshMessageHistory() {
    if (messagesRefreshing || !messageHistory) return;
    messagesRefreshing = true;
    try {
      const response = await fetch("/api/concord/messages", { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      messageHistory.replaceChildren();
      if (!response.ok) {
        messageHistoryState.textContent = payload.error || "Message history is unavailable.";
        return;
      }
      if (!payload.available) {
        messageHistoryState.textContent = payload.reason || "Message history is not available.";
        return;
      }
      const records = [...(payload.inbox || []), ...(payload.outbox || [])]
        .sort((first, second) => String(second.createdAt).localeCompare(String(first.createdAt)));
      if (!records.length) {
        messageHistoryState.textContent = "No messages have been sent to or received by the dashboard identity yet.";
        return;
      }
      messageHistoryState.textContent = `${records.length} actual Concord message${records.length === 1 ? "" : "s"}`;
      for (const message of records) {
        const item = document.createElement("li");
        item.className = "message-record";
        const top = document.createElement("div");
        top.className = "message-record-top";
        const direction = document.createElement("strong");
        direction.textContent = message.recipientAgentId === payload.agentId ? `From ${message.senderAgentId}` : `To ${message.recipientAgentId}`;
        const status = document.createElement("span");
        status.className = "status-pill status-neutral";
        status.textContent = message.status || "status unavailable";
        top.append(direction, status);
        const content = document.createElement("p");
        content.className = "message-record-content";
        content.textContent = message.content || "Message content unavailable.";
        const meta = document.createElement("div");
        meta.className = "message-record-meta";
        const details = document.createElement("span");
        details.textContent = formatReceipt(message);
        const created = document.createElement("time");
        created.dateTime = message.createdAt || "";
        created.textContent = message.createdAt ? new Date(message.createdAt).toLocaleString() : "Time unavailable";
        meta.append(details, created);
        item.append(top, content, meta);
        if (message.taskId) {
          const context = document.createElement("span");
          context.className = "record-secondary";
          context.textContent = `Task ${message.taskId}`;
          item.append(context);
        }
        if (message.recipientAgentId === payload.agentId && message.expectsReply && !["replied", "failed"].includes(message.status)) {
          const reply = document.createElement("button");
          reply.className = "subtle-button message-reply";
          reply.type = "button";
          reply.textContent = "Reply";
          reply.addEventListener("click", () => {
            replyToMessageId = message.messageId;
            messageTarget.value = message.senderAgentId;
            messageContent.focus();
            setFormResult(messageResult, "pending", `Replying to ${message.senderAgentId}; the original message will be linked in Concord.`);
          });
          item.append(reply);
        }
        messageHistory.append(item);
      }
    } catch {
      messageHistoryState.textContent = "Could not reach Concord message history.";
    } finally {
      messagesRefreshing = false;
    }
  }

  function appendHistorySection(parent, title, entries, formatter) {
    const section = document.createElement("section");
    section.className = "history-section";
    const heading = document.createElement("h5");
    heading.textContent = title;
    section.append(heading);
    if (!entries.length) {
      const empty = document.createElement("p");
      empty.className = "record-secondary";
      empty.textContent = `No ${title.toLowerCase()} recorded in this Concord task context.`;
      section.append(empty);
    } else {
      const list = document.createElement("ul");
      list.className = "history-list";
      for (const entry of entries) {
        const item = document.createElement("li");
        item.textContent = formatter(entry);
        list.append(item);
      }
      section.append(list);
    }
    parent.append(section);
  }

  function renderTaskHistory(history) {
    taskHistoryContent.replaceChildren();
    const task = history.task || {};
    const summary = document.createElement("div");
    summary.className = "history-task-summary";
    const details = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = task.title || task.taskId || "Concord task";
    const meta = document.createElement("span");
    meta.className = "record-secondary";
    const owner = task.agentId || "Unassigned";
    const assignment = task.assignedAgentId ? ` · assigned to ${task.assignedAgentId}` : "";
    meta.textContent = `${task.status || "Status unavailable"} · version ${task.version ?? "—"} · owner ${owner}${assignment}`;
    details.append(title, meta);
    summary.append(details);
    taskHistoryContent.append(summary);

    appendHistorySection(taskHistoryContent, "Task updates", history.updates || [], entry => `#${entry.id} · ${entry.kind} · ${entry.agent} · ${entry.createdAt}\n${entry.content}`);
    appendHistorySection(taskHistoryContent, "Ownership history", history.ownershipHistory || [], entry => `${entry.transition}: ${entry.fromStatus} → ${entry.toStatus} · ${entry.fromAgentId || "unassigned"} → ${entry.toAgentId || "unassigned"} · v${entry.fromVersion} → v${entry.toVersion} · ${entry.createdAt}${entry.reason ? `\n${entry.reason}` : ""}`);
    appendHistorySection(taskHistoryContent, "Handoffs", [history.pendingHandoff, history.latestHandoff].filter((item, index, all) => item && all.findIndex(other => other?.id === item.id) === index), entry => `${entry.status || entry.deliveryStatus || "Handoff record"} · ${entry.fromAgentId || "sender unavailable"} → ${entry.toAgentId || "recipient unavailable"} · ${entry.whatChanged || "No handoff summary provided."}`);
    appendHistorySection(taskHistoryContent, "Reviews", history.latestReview ? [history.latestReview] : [], entry => `Review evidence recorded${entry.createdAt ? ` · ${entry.createdAt}` : ""} · ${entry.testsRun?.length ?? 0} tests · ${entry.guardrailsChecked?.length ?? 0} guardrails · ${entry.openQuestions?.length ?? 0} open questions${entry.openQuestions?.length ? `\n${entry.openQuestions.join("\n")}` : ""}`);
    appendHistorySection(taskHistoryContent, "Task-linked messages visible to the dashboard service", history.messages || [], entry => `${entry.senderAgentId} → ${entry.recipientAgentId} · ${entry.status} · ${entry.createdAt}\n${entry.content}`);
    taskHistoryState.hidden = true;
    taskHistoryContent.hidden = false;
  }

  async function loadTaskHistory(taskId) {
    if (!taskId || taskHistoryRefreshing) return;
    taskHistoryRefreshing = true;
    taskHistoryState.hidden = false;
    taskHistoryContent.hidden = true;
    taskHistoryState.textContent = "Loading task history from Concord…";
    try {
      const response = await fetch(`/api/concord/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.available) {
        taskHistoryState.textContent = payload.error || "Task history is unavailable.";
        return;
      }
      renderTaskHistory(payload.history);
    } catch {
      taskHistoryState.textContent = "Could not reach Concord task history.";
    } finally {
      taskHistoryRefreshing = false;
    }
  }

  async function submitMessage(event) {
    event.preventDefault();
    const submit = messageForm.querySelector("button[type=submit]");
    submit.disabled = true;
    setFormResult(messageResult, "pending", "Sending through Concord…");
    try {
      const response = await fetch("/api/concord/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to_agent_id: messageTarget.value,
          content: messageContent.value,
          request_id: crypto.randomUUID(),
          ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Concord could not send the message.");
      const message = payload.message || {};
      if (message.delivery === "delivered") {
        setFormResult(messageResult, "success", `Concord reports delivery to ${message.recipientAgentId}; receipt: ${message.receipt?.ticks || message.status}.`);
      } else if (message.delivery === "queued_pull") {
        setFormResult(messageResult, "pending", `Concord queued the message for ${message.recipientAgentId}; it has not reached the agent session yet.`);
      } else {
        setFormResult(messageResult, "pending", `Concord recorded the message as ${message.status || "sent"}; delivery is ${message.delivery || "not confirmed"}.`);
      }
      messageContent.value = "";
      replyToMessageId = null;
      await refreshMessageHistory();
    } catch (error) {
      setFormResult(messageResult, "error", error.message || "Concord could not send the message.");
    } finally {
      submit.disabled = false;
    }
  }

  async function submitTask(event) {
    event.preventDefault();
    const submit = taskForm.querySelector("button[type=submit]");
    submit.disabled = true;
    setFormResult(taskResult, "pending", "Creating and assigning the Concord task…");
    try {
      const response = await fetch("/api/concord/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: taskTitle.value,
          description: taskDescription.value,
          to_agent_id: taskTarget.value,
          request_id: crypto.randomUUID(),
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Concord could not create the task.");
      const task = payload.task;
      knownTasks.set(task.taskId, task.title || task.taskId);
      populateTaskHistorySelect();
      taskHistorySelect.value = task.taskId;
      selectedTaskId = task.taskId;
      const notification = payload.notification || {};
      const assignment = payload.assignment || {};
      const assignmentText = assignment.status === "assigned"
        ? `Concord status ${task.status}, version ${task.version}, assigned to ${task.assignedAgentId}.`
        : `Concord created the task with status ${task.status}, but assignment failed: ${assignment.error || "refresh and inspect the task"}.`;
      const receiptText = notification.status === "failed"
        ? `Task is assigned; notification failed: ${notification.error || "Concord did not send the prompt."}`
        : notification.status === "not_attempted"
          ? notification.error || "No prompt was sent."
        : notification.delivery === "delivered"
          ? `Concord reports prompt delivery; receipt: ${notification.receipt?.ticks || notification.status}.`
          : notification.delivery === "queued_pull"
            ? `Concord queued the task-linked prompt for ${notification.recipientAgentId}; it has not reached the agent session yet.`
          : `Task is assigned; prompt delivery is ${notification.delivery || "not confirmed"}.`;
      const taskResultState = assignment.status !== "assigned" || notification.status === "failed" ? "error" : "success";
      setFormResult(taskResult, taskResultState, `${task.taskId} · ${assignmentText} ${receiptText}`);
      taskTitle.value = "";
      taskDescription.value = "";
      await loadTaskHistory(task.taskId);
      await refreshMessageHistory();
    } catch (error) {
      setFormResult(taskResult, "error", error.message || "Concord could not create the task.");
    } finally {
      submit.disabled = false;
    }
  }

  function renderState(payload) {
    const state = payload?.state;
    if (!state || typeof state !== "object") throw new Error("Workspace data is missing");
    renderAgents(state);
    renderTasks(state);
    hasSnapshot = true;
    snapshotNote.textContent = payload.fetchedAt
      ? `Workspace snapshot updated ${new Date(payload.fetchedAt).toLocaleTimeString()}.`
      : "Workspace snapshot received.";
  }

  async function pollDashboard() {
    let nextDelay = 5000;
    try {
      const [healthResult, stateResult] = await Promise.allSettled([
        fetch("/api/health", { cache: "no-store" }),
        fetch("/api/concord/state", { cache: "no-store" }),
      ]);

      if (healthResult.status === "fulfilled") {
        const health = await healthResult.value.json().catch(() => ({}));
        if (healthResult.value.ok && health.concord?.status === "connected") {
          setConnection("connected", "Connected to Concord", "Workspace data is refreshing automatically.");
        } else if (health.concord?.status === "connecting") {
          setConnection("loading", "Connecting to Concord", "The local server is starting its MCP connection.");
          nextDelay = 1500;
        } else {
          setConnection("disconnected", "Concord disconnected", "The local server will retry its connection.");
        }
      } else {
        setConnection("disconnected", "Local server unavailable", "Start AgentHandshake with node server.js.");
      }

      if (stateResult.status === "fulfilled") {
        const payload = await stateResult.value.json().catch(() => ({}));
        if (stateResult.value.ok && payload.state) {
          renderState(payload);
          if (payload.status === "stale") {
            setConnection("disconnected", "Showing saved workspace snapshot", "Concord is disconnected; this data may be out of date.");
          }
        } else if (!hasSnapshot) {
          const message = payload.error || "Workspace data is not available yet.";
          showPanelState(agentsState, agentList, message);
          showPanelState(tasksState, taskList, message);
          agentCount.textContent = "—";
          presenceCount.textContent = "—";
          taskCount.textContent = "—";
          agentsPanelCount.textContent = "—";
          tasksPanelCount.textContent = "—";
          snapshotNote.textContent = "Waiting for the first successful Concord snapshot.";
          nextDelay = 2500;
        } else {
          snapshotNote.textContent = "Refresh failed; showing the last snapshot received.";
        }
      } else if (!hasSnapshot) {
        showPanelState(agentsState, agentList, "Could not reach the local AgentHandshake server.");
        showPanelState(tasksState, taskList, "Could not reach the local AgentHandshake server.");
        nextDelay = 2500;
      }
      await refreshMessageHistory();
      if (selectedTaskId) await loadTaskHistory(selectedTaskId);
    } catch {
      setConnection("disconnected", "Local server unavailable", "Start AgentHandshake with node server.js.");
      if (!hasSnapshot) {
        showPanelState(agentsState, agentList, "Could not load Concord workspace data.");
        showPanelState(tasksState, taskList, "Could not load Concord workspace data.");
      }
    } finally {
      window.setTimeout(pollDashboard, nextDelay);
    }
  }

  messageForm.addEventListener("submit", submitMessage);
  taskForm.addEventListener("submit", submitTask);
  refreshMessagesButton.addEventListener("click", refreshMessageHistory);
  taskHistorySelect.addEventListener("change", () => {
    selectedTaskId = taskHistorySelect.value;
    loadTaskHistoryButton.disabled = !selectedTaskId;
    if (!selectedTaskId) {
      taskHistoryContent.hidden = true;
      taskHistoryState.hidden = false;
      taskHistoryState.textContent = "Select a task to inspect its Concord history.";
    }
  });
  loadTaskHistoryButton.addEventListener("click", () => loadTaskHistory(taskHistorySelect.value));

  pollDashboard();
}
