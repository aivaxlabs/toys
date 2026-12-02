const MAX_PDF_BYTES = 30 * 1024 * 1024;
const MAX_HISTORY = 20;
const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  "account", "account-name", "sign-in", "sign-in-button", "sign-out", "steps", "setup", "settings", "topic",
  "dropzone", "pick-files", "pdfs", "file-list", "difficulty", "format", "count", "language", "generate", "answer",
  "exam-title", "questions", "grade", "edit", "review", "score", "score-detail", "results", "again", "error",
  "status", "meter", "example", "answer-progress", "answered-count", "workspace", "retake", "reuse-note",
  "history-list", "history-title", "history-empty", "history-note", "generation", "generation-title", "generation-count",
  "generation-progress", "generation-status", "upload-progress", "overview-status", "overview-progress",
  "overview-content", "overview-retry",
].map((id) => [id, $(id)]));

let account;
let files = [];
let exam;
let activeEntry;
let historyEntries = [];
let preview = false;
let busy = false;
let usage = { time: 0, chat: 0, missingChatCost: false };

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function error(message = "") {
  ui.error.textContent = message;
  ui.error.hidden = !message;
}

function status(message = "") {
  ui.status.textContent = message;
  ui.status.hidden = !message;
}

function stage(target, focus) {
  const stages = ["setup", "answer", "review"];
  for (const name of stages) ui[name].hidden = name !== target;
  [...ui.steps.children].forEach((step, index) => {
    const current = stages[index] === target;
    if (current) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  });
  focus?.focus();
}

function setBusy(value) {
  busy = value;
  for (const id of ["settings", "generate", "questions", "grade", "edit", "sign-out", "again", "retake", "overview-retry"]) {
    ui[id].disabled = value;
  }
  for (const button of ui["history-list"].querySelectorAll("button")) button.disabled = value;
  if (!value) status();
}

function setAccount(value) {
  account = value;
  ui.account.hidden = !account;
  ui["sign-in"].hidden = Boolean(account);
  ui.example.hidden = Boolean(account);
  ui.steps.hidden = !account;
  ui.workspace.hidden = !account;
  activeEntry = null;
  historyEntries = account ? loadHistory() : [];
  ui["history-note"].textContent = "Saved in this browser. PDFs are not stored.";
  renderHistory();
  ui["account-name"].textContent = account?.name || account?.email || "";
  if (!account) {
    files = [];
    exam = null;
    ui.setup.reset();
    ui["reuse-note"].hidden = true;
    ui.count.min = "1";
    ui.questions.replaceChildren();
    ui.results.replaceChildren();
    usage = { time: 0, chat: 0, missingChatCost: false };
    ui.meter.hidden = true;
    renderFiles();
  }
  stage(account ? "setup" : null);
}

function requestError(code, data) {
  if (code === 401) setAccount(null);
  return new Error(typeof data?.error === "string" ? data.error : "The request could not be completed. Try again.");
}

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw requestError(response.status, data);
  return data;
}

function post(url, data) {
  return request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
}

ui["sign-in-button"].addEventListener("click", async () => {
  error();
  ui["sign-in-button"].disabled = true;
  try {
    const oauth = await post("/api/auth/start", { next: location.pathname });
    oauth.returnUrl = new URL(oauth.returnUrl, location.origin).href;
    const result = await post("https://inference.aivax.net/api/v1/auth/oauth", oauth);
    location.assign(result.data.authorizationUrl);
  } catch (cause) {
    error(cause.message);
    ui["sign-in-button"].disabled = false;
  }
});

ui["sign-out"].addEventListener("click", async () => {
  setBusy(true);
  error();
  try {
    await post("/api/auth/logout", {});
    setAccount(null);
    ui["sign-in-button"].focus();
  } catch (cause) {
    error(cause.message);
  } finally {
    setBusy(false);
  }
});

function historyKey() {
  return account?.email ? `toys.practice-exam.v1:${account.email.toLowerCase()}` : null;
}

function loadHistory() {
  const key = historyKey();
  if (!key) return [];
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    const key = historyKey();
    if (!key) throw new Error("Account identity unavailable");
    localStorage.setItem(key, JSON.stringify(historyEntries));
  } catch {
    ui["history-note"].textContent = "History could not be saved. New exams are available until you leave this page.";
  }
  renderHistory();
}

function historyButton(label, onClick, className = "button secondary small") {
  const button = el("button", label, className);
  button.type = "button";
  button.disabled = busy;
  button.addEventListener("click", onClick);
  return button;
}

function renderHistory() {
  ui["history-empty"].hidden = historyEntries.length !== 0;
  ui["history-list"].replaceChildren(...historyEntries.map((entry) => {
    const row = el("li", null, "exam-history-row");
    const heading = el("h3", entry.exam.title);
    heading.lang = entry.exam.language;
    const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(entry.created));
    const meta = el("p", `${date} · ${entry.exam.questions.length} questions`, "muted");
    const actions = el("div", null, "exam-actions");
    actions.append(
      historyButton("View exam", () => viewHistory(entry)),
      historyButton("Reuse setup", () => reuseHistory(entry)),
    );
    if (entry.attempt) actions.append(historyButton("View results", () => viewHistory(entry, true)));
    const remove = historyButton("Remove", () => {
      if (!window.confirm(`Remove “${entry.exam.title}” from this browser?`)) return;
      historyEntries = historyEntries.filter((item) => item.id !== entry.id);
      saveHistory();
      ui["history-title"].focus();
    }, "exam-history-remove");
    remove.setAttribute("aria-label", `Remove ${entry.exam.title} from history`);
    row.append(heading, meta, actions, remove);
    return row;
  }));
}

function openExam(readOnly = false) {
  preview = readOnly;
  ui.answer.toggleAttribute("data-preview", readOnly);
  ui.grade.hidden = readOnly;
  ui.retake.hidden = !readOnly;
  renderQuestions(exam);
  stage("answer", ui["exam-title"]);
}

function viewHistory(entry, results = false) {
  error();
  activeEntry = entry;
  exam = entry.exam;
  if (results) {
    renderReview(entry.attempt.answers, entry.attempt.grades);
    renderOverview(entry.attempt.overview);
    stage("review", ui.score);
  } else {
    openExam(true);
  }
}

function reuseHistory(entry) {
  error();
  files = [];
  for (const id of ["topic", "difficulty", "format", "count", "language"]) ui[id].value = entry.settings[id];
  const note = ui["reuse-note"];
  note.hidden = !entry.pdfNames.length;
  note.textContent = entry.pdfNames.length ? `Reattach the source PDFs to use them again: ${entry.pdfNames.join(", ")}.` : "";
  renderFiles();
  stage("setup", ui.topic);
}

function recordUsage(result) {
  usage.time += result.elapsedMs ?? 0;
  if (typeof result.cost === "number") usage.chat += result.cost;
  else usage.missingChatCost = true;

  const cost = usage.missingChatCost ? "See console for full cost" : `Estimated cost $${usage.chat.toFixed(4)}`;
  ui.meter.textContent = `This session · ${cost} · ${(usage.time / 1000).toFixed(1)} s processing`;
  ui.meter.hidden = false;
}

function renderFiles() {
  ui["file-list"].replaceChildren(...files.map((file) => {
    const size = file.size < 1024 * 1024 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
    const name = el("span", file.name, "name");
    name.title = file.name;
    const remove = el("button", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.addEventListener("click", () => {
      files = files.filter((item) => item !== file);
      error();
      renderFiles();
      ui["pick-files"].focus();
    });
    const icon = el("i", null, "ri-file-pdf-2-line");
    icon.setAttribute("aria-hidden", "true");
    const row = el("li", null, "file-chip");
    row.append(icon, name, el("span", size, "muted"), remove);
    return row;
  }));
  ui["file-list"].hidden = !files.length;
  updateMinimumCount();
}

function addFiles(incoming) {
  if (busy) return;
  const rejected = new Set();
  for (const file of incoming) {
    if (!/\.pdf$/i.test(file.name)) rejected.add("Only PDF files can be added.");
    else if (!file.size) rejected.add("Empty PDFs cannot be added.");
    else if (file.size > MAX_PDF_BYTES) rejected.add("Each PDF must be 30 MB or smaller.");
    else if (files.some((entry) => entry.name === file.name && entry.size === file.size && entry.lastModified === file.lastModified)) continue;
    else if (files.length === 3) rejected.add("You can add up to 3 PDFs. Remove one to add another.");
    else files.push(file);
  }
  renderFiles();
  error([...rejected].join(" "));
}

ui["pick-files"].addEventListener("click", () => ui.pdfs.click());
ui.pdfs.addEventListener("change", () => {
  addFiles(ui.pdfs.files);
  ui.pdfs.value = "";
});
ui.dropzone.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = busy ? "none" : "copy";
  ui.dropzone.classList.toggle("is-over", !busy);
});
ui.dropzone.addEventListener("dragleave", (event) => {
  if (!ui.dropzone.contains(event.relatedTarget)) ui.dropzone.classList.remove("is-over");
});
ui.dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  ui.dropzone.classList.remove("is-over");
  addFiles(event.dataTransfer.files);
});
function updateMinimumCount() {
  const minimum = Math.max(files.length, ui.format.value === "mixed" ? 2 : 1);
  ui.count.min = String(minimum);
  if (ui.count.valueAsNumber < minimum) ui.count.value = String(minimum);
}

ui.format.addEventListener("change", updateMinimumCount);

function generationProgress(done, total, message) {
  ui["generation-progress"].max = total;
  ui["generation-progress"].value = done;
  ui["generation-count"].textContent = `${done} of ${total} complete`;
  ui["generation-status"].textContent = message;
}

function generateFromPdf(file, settings, index, total) {
  const progress = ui["upload-progress"];
  progress.hidden = false;
  progress.setAttribute("aria-label", "Current PDF upload");
  progress.removeAttribute("value");
  generationProgress(index, total, `Uploading ${file.name}…`);

  return new Promise((resolve, reject) => {
    const req = new XMLHttpRequest();
    req.open("POST", "/api/practice-exam/generate");
    req.responseType = "json";
    req.setRequestHeader("Content-Type", "application/pdf");
    req.setRequestHeader("X-Exam-Settings", encodeURIComponent(JSON.stringify(settings)));
    req.upload.addEventListener("progress", ({ lengthComputable, loaded, total: bytes }) => {
      if (!lengthComputable || !bytes) return;
      progress.max = bytes;
      progress.value = loaded;
    });
    req.upload.addEventListener("load", () => {
      progress.setAttribute("aria-label", "Waiting for the model");
      progress.removeAttribute("value");
      generationProgress(index, total, `Writing questions from PDF ${index + 1} of ${total}: ${file.name}`);
    });
    req.addEventListener("load", () => {
      if (req.status >= 200 && req.status < 300) resolve(req.response);
      else reject(requestError(req.status, req.response));
    });
    req.addEventListener("error", () => reject(requestError(req.status)));
    req.addEventListener("abort", () => reject(requestError(req.status)));
    req.send(file);
  }).finally(() => { progress.hidden = true; });
}

async function generateExam(settings) {
  if (!files.length) {
    generationProgress(0, 1, "Writing questions from your topic…");
    const progress = ui["upload-progress"];
    progress.hidden = false;
    progress.setAttribute("aria-label", "Waiting for the model");
    progress.removeAttribute("value");
    const data = await post("/api/practice-exam/generate", settings).finally(() => { progress.hidden = true; });
    recordUsage(data);
    generationProgress(1, 1, "Putting the exam together…");
    return data.exam;
  }

  let title;
  const questions = [];
  // Each model call sees one full PDF, so three 30 MB files never share a base64 request.
  for (const [index, file] of files.entries()) {
    const count = Math.floor(settings.count / files.length) + Number(index < settings.count % files.length);
    const startWithEssay = settings.format === "mixed" && questions.length % 2 === 1;
    const batch = { ...settings, count, startWithEssay };
    if (settings.format === "mixed" && count === 1) batch.format = startWithEssay ? "essay" : "choice";

    try {
      const data = await generateFromPdf(file, batch, index, files.length);
      recordUsage(data);
      generationProgress(index + 1, files.length, "Putting the exam together…");
      title ??= data.exam.title;
      questions.push(...data.exam.questions);
    } catch (cause) {
      if (!account) throw cause;
      throw new Error(`${file.name}: ${cause.message}`);
    }
  }

  if (files.length > 1) title = settings.topic || (settings.language === "pt-BR" ? "Simulado" : "Practice exam");
  return { title, questions };
}

ui.setup.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  error();
  const topic = ui.topic.value.trim();
  if (!topic && !files.length) {
    error("Enter a topic or add at least one PDF.");
    ui.topic.focus();
    return;
  }
  const settings = {
    topic, difficulty: ui.difficulty.value, format: ui.format.value, count: ui.count.valueAsNumber, language: ui.language.value,
  };

  setBusy(true);
  ui.generation.hidden = false;
  ui["generation-title"].textContent = "Generating your exam";
  ui["generation-progress"].removeAttribute("data-stopped");
  try {
    exam = { ...await generateExam(settings), language: settings.language };
    activeEntry = { id: crypto.randomUUID(), created: Date.now(), settings, pdfNames: files.map(({ name }) => name), exam };
    historyEntries = [activeEntry, ...historyEntries].slice(0, MAX_HISTORY);
    saveHistory();
    ui.generation.hidden = true;
    openExam();
  } catch (cause) {
    if (account) {
      ui["generation-title"].textContent = "Generation stopped";
      ui["generation-progress"].setAttribute("data-stopped", "");
      ui["generation-status"].textContent = cause.message;
    } else {
      ui.generation.hidden = true;
      error(cause.message);
    }
  } finally {
    setBusy(false);
  }
});

function svgElement(tag, attributes, text) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (text != null) element.textContent = text;
  return element;
}

function renderArtifact(artifact, language) {
  const figure = el("figure", null, "exam-artifact");
  figure.append(el("figcaption", artifact.caption));
  if (artifact.type === "passage") {
    figure.append(el("blockquote", artifact.text, "exam-passage"));
  } else if (artifact.type === "chart") {
    const number = new Intl.NumberFormat(language, { maximumFractionDigits: 6 });
    const max = Math.max(1, ...artifact.values.map(({ value }) => value));
    const chart = el("ul", null, "exam-chart");
    const caption = el("span", artifact.unit, "exam-chart-unit");
    for (const { label, value } of artifact.values) {
      const row = el("li", null, "exam-chart-row");
      const track = el("span", null, "exam-chart-track");
      const bar = el("span");
      bar.style.width = `${100 * value / max}%`;
      track.setAttribute("aria-hidden", "true");
      track.append(bar);
      row.append(el("span", label), el("strong", number.format(value)), track);
      chart.append(row);
    }
    figure.append(caption, chart);
  } else if (artifact.type === "diagram") {
    const flow = el("ol", null, "exam-diagram");
    flow.append(...artifact.steps.map((step) => el("li", step)));
    figure.append(flow);
  } else if (artifact.type === "image") {
    const image = svgElement("svg", {
      viewBox: "0 0 400 220", class: "exam-illustration", role: "img", "aria-label": artifact.description,
    });
    for (const mark of artifact.marks) {
      const x = mark.x * 4;
      const y = mark.y * 2.2;
      const isCircle = mark.shape === "circle";
      const shape = isCircle ? svgElement("circle", { cx: x, cy: y, r: 17 }) :
        svgElement("rect", { x: x - 18, y: y - 13, width: 36, height: 26, rx: 3 });
      image.append(shape, svgElement("text", { x, y: y + 4, "text-anchor": "middle" }, mark.label));
    }
    figure.append(image, el("p", artifact.description, "exam-illustration-description"));
  }
  return figure;
}

function renderQuestions({ title, questions, language }) {
  ui["exam-title"].lang = language;
  ui["exam-title"].textContent = title;
  ui.questions.lang = language;
  ui.questions.replaceChildren(...questions.map((question, index) => {
    const card = el("div", null, "exam-question");
    const field = el("fieldset");
    card.append(field);
    const label = el("legend", `${index + 1}. ${question.title ?? question.statement}`);
    field.append(label);
    if (question.artifact) field.append(renderArtifact(question.artifact, language));
    if (question.title) {
      const statement = el("p", question.statement, "exam-statement");
      statement.id = `exam-statement-${index}`;
      field.setAttribute("aria-describedby", statement.id);
      field.append(statement);
    }
    if (question.type === "essay" && !preview) {
      const answer = el("textarea");
      answer.name = `q${index}`;
      answer.rows = 3;
      answer.maxLength = 1500;
      answer.placeholder = language === "pt-BR" ? "Sua resposta" : "Your answer";
      answer.setAttribute("aria-label", label.textContent);
      if (question.title) answer.setAttribute("aria-describedby", `exam-statement-${index}`);
      field.append(answer);
    } else if (question.type === "choice") {
      const options = el("div", null, "exam-choices");
      question.options.forEach((option, number) => {
        const label = el(preview ? "div" : "label", null, "exam-choice");
        if (!preview) {
          const input = el("input");
          input.type = "radio";
          input.name = `q${index}`;
          input.value = number;
          label.append(input);
        }
        const letter = el("span", "ABCD"[number], "exam-letter");
        letter.setAttribute("aria-hidden", "true");
        label.append(letter, el("span", option));
        options.append(label);
      });
      field.append(options);
    }
    return card;
  }));
  updateAnswerProgress();
}

function updateAnswerProgress() {
  if (!exam || preview) return;
  const answers = new FormData(ui.answer);
  const total = exam.questions.length;
  const answered = exam.questions.reduce((count, _, index) => count + Number(Boolean(answers.get(`q${index}`)?.trim())), 0);
  ui["answer-progress"].max = total;
  ui["answer-progress"].value = answered;
  ui["answered-count"].textContent = `${answered} of ${total} answered`;
}

ui.questions.addEventListener("input", updateAnswerProgress);
ui.retake.addEventListener("click", () => openExam());

ui.answer.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !exam || preview) return;
  error();
  const form = new FormData(ui.answer);
  const answers = exam.questions.map((question, index) => {
    const value = form.get(`q${index}`);
    return question.type === "essay" ? value?.trim() || null : value == null ? null : Number(value);
  });
  const essays = exam.questions.flatMap((question, index) => question.type === "essay" && answers[index]
    ? [{ statement: question.statement, key: question.explanation, answer: answers[index], artifact: question.artifact }]
    : []);
  setBusy(true);
  try {
    let grades = [];
    if (essays.length) {
      status("Grading your written answers…");
      const data = await post("/api/practice-exam/grade", { essays, language: exam.language });
      recordUsage(data);
      grades = data.grades;
    }
    activeEntry.attempt = { answers, grades, overview: null };
    saveHistory();
    renderReview(answers, grades);
    stage("review", ui.score);
    status();
    await generateOverview();
  } catch (cause) {
    error(cause.message);
  } finally {
    setBusy(false);
  }
});

function renderOverview(overview, message = "", waiting = false) {
  const content = ui["overview-content"];
  content.replaceChildren();
  content.hidden = !overview;
  ui["overview-status"].textContent = message || (!overview && !waiting ? "No study analysis saved yet." : "");
  ui["overview-progress"].hidden = !waiting;
  ui["overview-retry"].hidden = Boolean(overview) || waiting;
  if (!overview) return;

  const summary = el("p", overview.summary, "exam-overview-summary");
  summary.lang = exam.language;
  const findings = el("div", null, "exam-insights");
  for (const [label, entries] of [["Strengths", overview.strengths], ["What to work on", overview.gaps]]) {
    const section = el("section");
    section.append(el("h4", label));
    if (!entries.length) {
      section.append(el("p", label === "Strengths" ? "No strengths identified in this attempt." : "No gaps identified in the answers you submitted.", "muted"));
    } else {
      const list = el("ul");
      for (const finding of entries) {
        const row = el("li");
        const observation = el("p", finding.observation);
        observation.lang = exam.language;
        const links = el("div", null, "exam-evidence");
        for (const number of finding.questions) {
          const link = el("a", `Question ${number}`);
          link.href = `#review-question-${number}`;
          links.append(link);
        }
        row.append(observation, links);
        list.append(row);
      }
      section.append(list);
    }
    findings.append(section);
  }

  const plan = el("ol", null, "exam-plan");
  for (const { title, action, minutes } of overview.plan) {
    const step = el("li");
    const header = el("div", null, "exam-plan-head");
    const name = el("h4", title);
    const description = el("p", action);
    name.lang = description.lang = exam.language;
    header.append(name, el("span", `${minutes} min`, "muted"));
    step.append(header, description);
    plan.append(step);
  }
  content.append(summary, findings, el("h4", "Study activities", "exam-plan-label"), plan);
}

async function generateOverview() {
  const entry = activeEntry;
  const { answers, grades } = entry.attempt;
  let essayIndex = 0;
  const results = exam.questions.map((question, index) => {
    const answer = answers[index];
    const grade = answer == null ? { points: 0 } : question.type === "choice"
      ? { points: answer === question.correctOption ? 2 : 0 }
      : grades[essayIndex++];
    return {
      topic: question.topic,
      statement: question.statement,
      key: question.explanation,
      points: grade.points,
      answer: question.type === "choice" && answer != null ? question.options[answer] : answer,
      mistake: grade.mistake ?? null,
    };
  });

  renderOverview(null, "Analyzing your answers and preparing your study plan…", true);
  try {
    const data = await post("/api/practice-exam/overview", { language: exam.language, results });
    recordUsage(data);
    entry.attempt.overview = data.overview;
    saveHistory();
    renderOverview(data.overview);
  } catch (cause) {
    if (account) renderOverview(null, `${cause.message} Your score and review are saved.`);
    else error(cause.message);
  }
}

ui["overview-retry"].addEventListener("click", async () => {
  if (busy || !activeEntry?.attempt) return;
  setBusy(true);
  try {
    await generateOverview();
  } finally {
    setBusy(false);
  }
});

function reviewLine(label, value, language) {
  const line = el("p");
  const text = el("span", value);
  text.lang = language;
  line.append(el("strong", `${label}: `), text);
  return line;
}

function renderReview(answers, grades) {
  let essayIndex = 0;
  let points = 0;
  let correct = 0;
  let partial = 0;
  let skipped = 0;
  ui.results.replaceChildren(...exam.questions.map((question, index) => {
    const answer = answers[index];
    const grade = answer == null ? { points: 0 } : question.type === "choice"
      ? { points: answer === question.correctOption ? 2 : 0 }
      : grades[essayIndex++];
    const isCorrect = grade.points === 2;
    points += grade.points;
    if (isCorrect) correct++;
    if (grade.points === 1) partial++;
    if (answer == null) skipped++;

    const result = el("li", null, "exam-result");
    result.id = `review-question-${index + 1}`;
    result.tabIndex = -1;
    const heading = el("h4", `${index + 1}. ${question.title ?? question.statement}`);
    heading.lang = exam.language;
    const label = isCorrect ? "Correct" : answer == null ? "Skipped" : grade.points === 1 ? "Partly correct" : "Incorrect";
    const header = el("div", null, "exam-result-header");
    header.append(heading, el("span", label, `badge ${isCorrect ? "green" : answer == null || grade.points === 1 ? "amber" : "red"}`));
    result.append(header);
    if (question.artifact) {
      const artifact = renderArtifact(question.artifact, exam.language);
      artifact.lang = exam.language;
      result.append(artifact);
    }
    if (question.title) {
      const statement = el("p", question.statement, "exam-statement");
      statement.lang = exam.language;
      result.append(statement);
    }
    if (!isCorrect) {
      const feedback = el("div", null, "exam-feedback");
      if (question.type === "choice") {
        if (answer != null) feedback.append(reviewLine("Your answer", question.options[answer], exam.language));
        feedback.append(reviewLine("Correct answer", question.options[question.correctOption], exam.language));
      }
      feedback.append(reviewLine(grade.mistake ? "What to fix" : "Why", grade.mistake ?? question.explanation, exam.language));

      const next = el("div", null, "exam-next");
      const instruction = el("p", grade.nextStep ?? question.nextStep);
      instruction.lang = exam.language;
      next.append(el("strong", "Next step"), instruction);
      result.append(feedback, next);
    }
    return result;
  }));
  const total = exam.questions.length;
  ui.score.textContent = `${points / 2} / ${total} points`;
  const stats = [`${correct} correct`];
  if (partial) stats.push(`${partial} partly correct`);
  const wrong = total - correct - partial - skipped;
  if (wrong) stats.push(`${wrong} incorrect`);
  if (skipped) stats.push(`${skipped} skipped`);
  ui["score-detail"].textContent = stats.join(" · ");
}

for (const id of ["edit", "again"]) ui[id].addEventListener("click", () => {
  error();
  ui.generation.hidden = true;
  stage("setup", ui.topic);
});

if (navigator.language.toLowerCase().startsWith("pt")) ui.language.value = "pt-BR";
try {
  const config = await request("/api/config");
  setAccount(config.account);
} catch (cause) {
  error(`${cause.message} Reload the page to try again.`);
} finally {
  status();
}
