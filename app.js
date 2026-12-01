(() => {
  const STORAGE_KEY = "kawatte.rooms.v1";
  const welcome = document.querySelector("#welcome");
  const roomView = document.querySelector("#room-view");
  const createForm = document.querySelector("#create-room-form");
  const joinForm = document.querySelector("#join-room-form");
  const postDialog = document.querySelector("#post-dialog");
  const postForm = document.querySelector("#post-form");
  const toast = document.querySelector("#toast");
  const inviteRoomId = new URLSearchParams(location.search).get("room");
  let state = loadState();
  let activeRoomId = null;
  let nickname = "";
  let toastTimer;

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return saved && typeof saved === "object" && saved.rooms && typeof saved.rooms === "object"
        ? saved
        : { rooms: {} };
    } catch {
      return { rooms: {} };
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[character]);
  }

  function newRoomId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }

  function todayString() {
    const today = new Date();
    const month = String(today.getMonth() + 1).padStart(2, "0");
    const day = String(today.getDate()).padStart(2, "0");
    return `${today.getFullYear()}-${month}-${day}`;
  }

  function formatDate(dateString) {
    const date = new Date(`${dateString}T12:00:00`);
    return new Intl.DateTimeFormat("ja-JP", {
      month: "long", day: "numeric", weekday: "short"
    }).format(date);
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("visible"), 2400);
  }

  function getRoom() {
    return state.rooms[activeRoomId];
  }

  function setView(showRoom) {
    welcome.hidden = showRoom;
    roomView.hidden = !showRoom;
  }

  function enterRoom(roomId, name) {
    activeRoomId = roomId;
    nickname = name;
    setView(true);
    history.replaceState(null, "", `${location.pathname}${location.hash}`);
    renderRoom();
  }

  function shiftMarkup(shift, matched = false) {
    const date = escapeHtml(formatDate(shift.date));
    const memo = shift.memo ? `<p class="memo">${escapeHtml(shift.memo)}</p>` : "";
    if (matched) {
      const report = `【シフト交代報告】${date} ${escapeHtml(shift.startTime)}〜${escapeHtml(shift.endTime)} のシフトについて、${escapeHtml(shift.requester)}から${escapeHtml(shift.acceptedBy)}へ交代が成立しました。`;
      return `
        <article class="shift-card matched-card">
          <div class="shift-card-top"><span class="shift-date">${date}</span><span class="reason-tag">交代成立</span></div>
          <p class="shift-time">${escapeHtml(shift.startTime)} <span aria-hidden="true">〜</span> ${escapeHtml(shift.endTime)}</p>
          <div class="shift-meta"><span class="person-dot">${escapeHtml(shift.requester.slice(0, 1))}</span> 募集者：${escapeHtml(shift.requester)}</div>
          <div class="matched-pair"><span>${escapeHtml(shift.requester)}</span><span class="arrow" aria-hidden="true">→</span><span>${escapeHtml(shift.acceptedBy)}</span></div>
          ${memo}
          <button class="report-button" type="button" data-copy-report="${escapeHtml(report)}">店長・LINE報告用メッセージをコピー</button>
        </article>`;
    }
    return `
      <article class="shift-card">
        <div class="shift-card-top"><span class="shift-date">${date}</span><span class="reason-tag">${escapeHtml(shift.reason)}</span></div>
        <p class="shift-time">${escapeHtml(shift.startTime)} <span aria-hidden="true">〜</span> ${escapeHtml(shift.endTime)}</p>
        <div class="shift-meta"><span class="person-dot">${escapeHtml(shift.requester.slice(0, 1))}</span> 募集者：${escapeHtml(shift.requester)}</div>
        ${memo}
        <button class="accept-button" type="button" data-accept="${escapeHtml(shift.id)}">このシフトに入る</button>
      </article>`;
  }

  function renderRoom() {
    const room = getRoom();
    if (!room) {
      activeRoomId = null;
      setView(false);
      return;
    }
    document.querySelector("#room-name").textContent = room.name;
    const openShifts = room.shifts
      .filter((shift) => shift.status === "open")
      .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
    const matchedShifts = room.shifts
      .filter((shift) => shift.status === "matched")
      .sort((a, b) => b.date.localeCompare(a.date) || b.startTime.localeCompare(a.startTime));
    document.querySelector("#open-count").textContent = `${openShifts.length}件`;
    document.querySelector("#open-shifts").innerHTML = openShifts.map((shift) => shiftMarkup(shift)).join("");
    document.querySelector("#empty-state").hidden = openShifts.length > 0;
    document.querySelector("#matched-section").hidden = matchedShifts.length === 0;
    document.querySelector("#matched-shifts").innerHTML = matchedShifts.map((shift) => shiftMarkup(shift, true)).join("");
  }

  function copyText(text, successMessage) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(
        () => showToast(successMessage),
        () => showToast("コピーできませんでした。もう一度お試しください")
      );
      return;
    }
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.opacity = "0";
    document.body.append(textArea);
    textArea.select();
    try {
      if (document.execCommand("copy")) showToast(successMessage);
      else showToast("コピーできませんでした。もう一度お試しください");
    } finally {
      textArea.remove();
    }
  }

  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const formData = new FormData(createForm);
    const id = newRoomId();
    const room = { name: String(formData.get("storeName")).trim(), shifts: [] };
    state.rooms[id] = room;
    try {
      saveState();
      enterRoom(id, String(formData.get("nickname")).trim());
    } catch {
      delete state.rooms[id];
      showToast("保存できませんでした。端末の空き容量をご確認ください");
    }
  });

  if (inviteRoomId) {
    createForm.hidden = true;
    joinForm.hidden = false;
    const room = state.rooms[inviteRoomId];
    document.querySelector("#join-room-description").textContent = room
      ? `${room.name} のルームに参加します`
      : "この端末にルーム情報がないため、新しいルームとして参加します";
    if (!room) {
      state.rooms[inviteRoomId] = { name: "店舗ルーム", shifts: [] };
      saveState();
    }
  } else {
    createForm.hidden = false;
    joinForm.hidden = true;
  }

  joinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!inviteRoomId || !state.rooms[inviteRoomId]) return;
    const name = String(new FormData(joinForm).get("nickname")).trim();
    if (!name) return;
    enterRoom(inviteRoomId, name);
  });

  document.querySelector("#copy-invite").addEventListener("click", () => {
    const inviteUrl = `${location.origin}${location.pathname}?room=${encodeURIComponent(activeRoomId)}`;
    copyText(inviteUrl, "招待リンクをコピーしました");
  });

  document.querySelector("#leave-room").addEventListener("click", () => {
    activeRoomId = null;
    nickname = "";
    setView(false);
    createForm.hidden = false;
    joinForm.hidden = true;
  });

  document.querySelector("#open-post-form").addEventListener("click", () => {
    const dateInput = postForm.elements.date;
    dateInput.min = todayString();
    dateInput.value = dateInput.min;
    postDialog.showModal();
  });

  document.querySelectorAll("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => postDialog.close());
  });

  postDialog.addEventListener("click", (event) => {
    if (event.target === postDialog) postDialog.close();
  });

  postForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(postForm);
    const date = String(data.get("date"));
    const startTime = String(data.get("startTime"));
    const endTime = String(data.get("endTime"));
    if (date < todayString()) {
      showToast("過去の日付は選べません");
      return;
    }
    if (startTime >= endTime) {
      showToast("終了時間は開始時間より後にしてください");
      return;
    }
    getRoom().shifts.push({
      id: newRoomId(),
      date,
      startTime,
      endTime,
      reason: String(data.get("reason")),
      memo: String(data.get("memo")).trim(),
      requester: nickname,
      status: "open"
    });
    try {
      saveState();
      renderRoom();
      postForm.reset();
      postDialog.close();
      showToast("代打募集を投稿しました");
    } catch {
      getRoom().shifts.pop();
      showToast("保存できませんでした。端末の空き容量をご確認ください");
    }
  });

  document.querySelector("#open-shifts").addEventListener("click", (event) => {
    const button = event.target.closest("[data-accept]");
    if (!button) return;
    const shift = getRoom().shifts.find((item) => item.id === button.dataset.accept && item.status === "open");
    if (!shift) return;
    if (shift.requester === nickname) {
      showToast("自分が募集したシフトは引き受けられません");
      return;
    }
    if (!window.confirm(`${formatDate(shift.date)} ${shift.startTime}〜${shift.endTime} のシフトを引き受けますか？`)) return;
    shift.status = "matched";
    shift.acceptedBy = nickname;
    try {
      saveState();
      renderRoom();
      document.querySelector("#matched-section").scrollIntoView({ behavior: "smooth", block: "start" });
      showToast("交代が成立しました");
    } catch {
      shift.status = "open";
      delete shift.acceptedBy;
      showToast("保存できませんでした。もう一度お試しください");
    }
  });

  document.querySelector("#matched-shifts").addEventListener("click", (event) => {
    const button = event.target.closest("[data-copy-report]");
    if (button) copyText(button.dataset.copyReport, "報告用メッセージをコピーしました");
  });
})();
