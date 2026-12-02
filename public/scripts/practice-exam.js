const MAX_PDF_BYTES = 30 * 1024 * 1024;
const OCR_PRICE_PER_1000 = { free: 0.15, pro: 0.05, max: 0.03, ultimate: 0.02 };
const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  "account", "account-name", "sign-in", "sign-in-button", "sign-out", "steps", "setup", "settings", "topic",
  "dropzone", "pick-files", "pdfs", "file-list", "difficulty", "format", "count", "language", "generate", "answer",
  "exam-title", "sampled", "questions", "grade", "edit", "review", "score", "score-detail", "results", "again", "error",
  "status", "meter",
].map((id) => [id, $(id)]));

let account;
let files = [];
let exam;
let busy = false;
let usage = { time: 0, ocr: 0, chat: 0, missingChatCost: false };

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
    step.classList.toggle("is-active", current);
    if (current) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  });
  focus?.focus();
}

function setBusy(value) {
  busy = value;
  for (const id of ["settings", "generate", "questions", "grade", "edit", "sign-out"]) ui[id].disabled = value;
  if (!value) status();
}

function setAccount(value) {
  account = value;
  ui.account.hidden = !account;
  ui["sign-in"].hidden = Boolean(account);
  ui.steps.hidden = !account;
  ui["account-name"].textContent = account?.name || account?.email || "";
  if (!account) {
    files = [];
    exam = null;
    ui.setup.reset();
    ui.count.min = "1";
    ui.questions.replaceChildren();
    ui.results.replaceChildren();
    usage = { time: 0, ocr: 0, chat: 0, missingChatCost: false };
    ui.meter.hidden = true;
    renderFiles();
  }
  stage(account ? "setup" : null);
}

async function request(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) setAccount(null);
    throw new Error(typeof data?.error === "string" ? data.error : "The request could not be completed. Try again.");
  }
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

function recordUsage(result) {
  usage.time += result.elapsedMs ?? 0;
  if ("processingUnits" in result) usage.ocr += result.processingUnits ?? 0;
  if ("cost" in result) {
    if (typeof result.cost === "number") usage.chat += result.cost;
    else usage.missingChatCost = true;
  }

  const rate = OCR_PRICE_PER_1000[account?.plan?.toLowerCase()];
  const estimate = usage.chat + usage.ocr * (rate ?? 0) / 1000;
  const hasFullEstimate = !usage.missingChatCost && (!usage.ocr || rate != null);
  const cost = hasFullEstimate ? `Estimated cost $${estimate.toFixed(4)}` : "See console for full cost";
  const ocr = usage.ocr ? ` · ${usage.ocr.toLocaleString("en-US")} OCR processing units` : "";
  ui.meter.textContent = `This session · ${cost} · ${(usage.time / 1000).toFixed(1)} s processing${ocr}`;
  ui.meter.hidden = false;
}

function renderFiles() {
  ui["file-list"].replaceChildren(...files.map((entry) => {
    const { file, excerpt, sampled } = entry;
    const size = file.size < 1024 * 1024 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
    const name = el("span", file.name, "name");
    name.title = file.name;
    const remove = el("button", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.addEventListener("click", () => {
      files = files.filter((item) => item !== entry);
      error();
      renderFiles();
      ui["pick-files"].focus();
    });
    const row = el("li", null, "file-chip");
    row.append(name, el("span", `${size}${excerpt ? (sampled ? " · Sampled" : " · Read") : ""}`, "small muted"), remove);
    return row;
  }));
  ui["file-list"].hidden = !files.length;
}

function addFiles(incoming) {
  if (busy) return;
  const rejected = new Set();
  for (const file of incoming) {
    if (!/\.pdf$/i.test(file.name)) rejected.add("Only PDF files can be added.");
    else if (!file.size) rejected.add("Empty PDFs cannot be added.");
    else if (file.size > MAX_PDF_BYTES) rejected.add("Each PDF must be 30 MB or smaller.");
    else if (files.some((entry) => entry.file.name === file.name && entry.file.size === file.size && entry.file.lastModified === file.lastModified)) continue;
    else if (files.length === 3) rejected.add("You can add up to 3 PDFs. Remove one to add another.");
    else files.push({ file });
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
ui.format.addEventListener("change", () => {
  ui.count.min = ui.format.value === "mixed" ? "2" : "1";
  if (+ui.count.value < +ui.count.min) ui.count.value = ui.count.min;
});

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
  let reading;
  try {
    for (const [index, entry] of files.entries()) {
      if (entry.excerpt) continue;
      reading = entry.file.name;
      status(`Reading PDF ${index + 1} of ${files.length}: ${reading}. Scans can take longer.`);
      const data = await request("/api/practice-exam/read-pdf", {
        method: "POST", headers: { "content-type": "application/pdf" }, body: entry.file,
      });
      entry.excerpt = data.excerpt;
      entry.sampled = data.sampled;
      recordUsage(data);
      renderFiles();
    }
    reading = null;
    status("Writing your questions…");
    const documents = files.map(({ file, excerpt }) => ({ name: file.name.slice(0, 200).toWellFormed(), excerpt }));
    const data = await post("/api/practice-exam/generate", { ...settings, documents });
    recordUsage(data);
    exam = { ...data.exam, language: settings.language };
    renderQuestions(exam);
    ui.sampled.hidden = !files.some((entry) => entry.sampled);
    stage("answer", ui["exam-title"]);
  } catch (cause) {
    error(reading && account ? `${reading}: ${cause.message}` : cause.message);
  } finally {
    setBusy(false);
  }
});

function renderQuestions({ title, questions, language }) {
  ui["exam-title"].lang = language;
  ui["exam-title"].textContent = title;
  ui.questions.lang = language;
  ui.questions.replaceChildren(...questions.map((question, index) => {
    const field = el("fieldset", null, "exam-question");
    const label = el("legend", `${index + 1}. ${question.statement}`);
    field.append(label);
    if (question.type === "essay") {
      const answer = el("textarea");
      answer.name = `q${index}`;
      answer.rows = 3;
      answer.maxLength = 1500;
      answer.placeholder = language === "pt-BR" ? "Sua resposta" : "Your answer";
      answer.setAttribute("aria-label", label.textContent);
      field.append(answer);
    } else {
      const options = el("div", null, "exam-choices");
      question.options.forEach((option, number) => {
        const label = el("label", null, "exam-choice");
        const input = el("input");
        input.type = "radio";
        input.name = `q${index}`;
        input.value = number;
        label.append(input, el("span", option));
        options.append(label);
      });
      field.append(options);
    }
    return field;
  }));
}

ui.answer.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !exam) return;
  error();
  const form = new FormData(ui.answer);
  const answers = exam.questions.map((question, index) => {
    const value = form.get(`q${index}`);
    return question.type === "essay" ? value?.trim() || null : value == null ? null : Number(value);
  });
  const essays = exam.questions.flatMap((question, index) => question.type === "essay" && answers[index]
    ? [{ statement: question.statement, key: question.explanation, answer: answers[index] }]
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
    renderReview(answers, grades);
    stage("review", ui.score);
  } catch (cause) {
    error(cause.message);
  } finally {
    setBusy(false);
  }
});

function reviewLine(label, value, language) {
  const line = el("p", null, "exam-feedback");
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
    const heading = el("h3", `${index + 1}. ${question.statement}`);
    heading.lang = exam.language;
    const label = isCorrect ? "Correct" : answer == null ? "Skipped" : grade.points === 1 ? "Partly correct" : "Incorrect";
    result.append(el("span", label, `badge ${isCorrect ? "green" : answer == null || grade.points === 1 ? "amber" : "red"}`), heading);
    if (!isCorrect) {
      if (question.type === "choice") {
        if (answer != null) result.append(reviewLine("Your answer", question.options[answer], exam.language));
        result.append(reviewLine("Correct answer", question.options[question.correctOption], exam.language));
      }
      result.append(reviewLine(grade.mistake ? "What to fix" : "Why", grade.mistake ?? question.explanation, exam.language));
      result.append(reviewLine("Next step", grade.nextStep ?? question.nextStep, exam.language));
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
