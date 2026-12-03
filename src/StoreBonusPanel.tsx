import { useEffect, useMemo, useState } from "react";
import { collection, deleteDoc, doc, onSnapshot, query, setDoc, where } from "firebase/firestore";
import { db } from "./firebase";

export interface ShiftLite {
  id?: string;
  date: string;
  start?: string;
  end?: string;
  staffName?: string;
  pay?: number;
}

export function isJapaneseHoliday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay();
  const nthMonday = Math.floor((d - 1) / 7) + 1;
  const fixed: Record<string, boolean> = {
    "1-1": true, "2-11": true, "2-23": true, "4-29": true,
    "5-3": true, "5-4": true, "5-5": true, "8-11": true,
    "11-3": true, "11-23": true,
  };
  if (fixed[`${m}-${d}`]) return true;
  if (dow === 1 && m === 1 && nthMonday === 2) return true;
  if (dow === 1 && m === 7 && nthMonday === 3) return true;
  if (dow === 1 && m === 9 && nthMonday === 3) return true;
  if (dow === 1 && m === 10 && nthMonday === 2) return true;
  const vernal = Math.floor(20.8431 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  const autumnal = Math.floor(23.2488 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  if (m === 3 && d === vernal) return true;
  if (m === 9 && d === autumnal) return true;
  if (dow === 1) {
    const prev = new Date(y, m - 1, d - 1);
    const prevStr = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}-${String(prev.getDate()).padStart(2, "0")}`;
    if (prev.getDay() === 0 && isJapaneseHoliday(prevStr)) return true;
  }
  return false;
}

export function isWeekendOrHoliday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dow = new Date(y, m - 1, d).getDay();
  return dow === 0 || dow === 6 || isJapaneseHoliday(dateStr);
}

export function downloadShiftsICS(shifts: ShiftLite[], roomName: string) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//KAWATTE//Shift//JP"];
  shifts.forEach((s, idx) => {
    const compactDate = s.date.replace(/-/g, "");
    const startClean = (s.start || "09:00").replace(":", "") + "00";
    const endClean = (s.end || "17:00").replace(":", "") + "00";
    lines.push(
      "BEGIN:VEVENT",
      `UID:kawatte-${compactDate}-${idx}@kawatte.app`,
      `DTSTAMP:${compactDate}T000000Z`,
      `DTSTART;TZID=Asia/Tokyo:${compactDate}T${startClean}`,
      `DTEND;TZID=Asia/Tokyo:${compactDate}T${endClean}`,
      `SUMMARY:シフト (${roomName || "KAWATTE"})`,
      "END:VEVENT"
    );
  });
  lines.push("END:VCALENDAR");
  const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "kawatte-shifts.ics";
  a.click();
  URL.revokeObjectURL(url);
}

interface PointAttendanceRecord {
  id: string;
  date: string;
  staffName: string;
  points: number;
}

export function StoreBonusAndToolsPanel({
  roomId,
  userId,
  userName,
  isAdmin,
  myShifts,
  allRoomShifts = [],
}: {
  roomId: string;
  userId: string;
  userName: string;
  isAdmin: boolean;
  myShifts: ShiftLite[];
  allRoomShifts?: ShiftLite[];
}) {
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const todayStr = now.toISOString().slice(0, 10);

  const [doubleDays, setDoubleDays] = useState<string[]>([]);
  const [newDoubleDate, setNewDoubleDate] = useState("");
  const [redeemedCount, setRedeemedCount] = useState(0);
  const [redeemHistory, setRedeemHistory] = useState<string[]>([]);
  const [pointRecords, setPointRecords] = useState<PointAttendanceRecord[]>([]);
  const [fuyoLimit, setFuyoLimit] = useState<number>(1030000);
  const [toast, setToast] = useState("");
  const [showMoreTools, setShowMoreTools] = useState(false);

  const [adminMonth, setAdminMonth] = useState(currentMonth);
  const [selectedAdminDate, setSelectedAdminDate] = useState(todayStr);
  const [extraSubName, setExtraSubName] = useState("");

  useEffect(() => {
    if (!roomId) return;
    const unsubConfig = onSnapshot(doc(db, "rooms", roomId, "extras", "config"), (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        setDoubleDays(Array.isArray(d.doubleDays) ? d.doubleDays : []);
      }
    });
    const qPts = query(
      collection(db, "rooms", roomId, "pointAttendance"),
      where("date", ">=", `${adminMonth}-01`)
    );
    const unsubPts = onSnapshot(qPts, (snap) => {
      const list: PointAttendanceRecord[] = [];
      snap.forEach((docSnap) => {
        list.push({ id: docSnap.id, ...(docSnap.data() as Omit<PointAttendanceRecord, "id">) });
      });
      setPointRecords(list);
    });
    return () => {
      unsubConfig();
      unsubPts();
    };
  }, [roomId, adminMonth]);

  useEffect(() => {
    if (!roomId || !userId) return;
    const unsubUser = onSnapshot(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      (snap) => {
        if (snap.exists()) {
          const d = snap.data();
          setRedeemedCount(Number(d.redeemedCount || 0));
          setRedeemHistory(Array.isArray(d.redeemHistory) ? d.redeemHistory : []);
          if (d.fuyoLimit) setFuyoLimit(Number(d.fuyoLimit));
        } else {
          setRedeemedCount(0);
          setRedeemHistory([]);
        }
      }
    );
    return () => unsubUser();
  }, [roomId, userId, currentMonth]);

  const myPointLogs = pointRecords.filter(
    (r) => r.date.startsWith(currentMonth) && r.staffName.trim() === userName.trim()
  );
  const earnedPoints = myPointLogs.reduce((sum, r) => sum + (doubleDays.includes(r.date) ? 2 : 1), 0);
  const currentPoints = redeemedCount > 0 ? 0 : earnedPoints;
  const ptProgress = Math.min(100, Math.round((currentPoints / 9) * 100));

  const handleRedeem = async (label: string, reqPt: number) => {
    if (currentPoints < reqPt) return;
    const nextHistory = [...redeemHistory, `${new Date().toLocaleDateString("ja-JP")} ${label} (${reqPt}pt)`];
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { redeemedCount: redeemedCount + 1, redeemHistory: nextHistory },
      { merge: true }
    );
    setToast(`${label}と引き換えました（残ptリセット）`);
    setTimeout(() => setToast(""), 3500);
  };

  const calendarCells = useMemo(() => {
    const [y, m] = adminMonth.split("-").map(Number);
    const firstDow = new Date(y, m - 1, 1).getDay();
    const daysInMonth = new Date(y, m, 0).getDate();
    const cells: (string | null)[] = [];
    for (let i = 0; i < firstDow; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    }
    return cells;
  }, [adminMonth]);

  const scheduledStaffForDay = useMemo(() => {
    const source = allRoomShifts.length > 0 ? allRoomShifts : myShifts;
    const namesFromShift = source
      .filter((s) => s.date === selectedAdminDate && s.staffName)
      .map((s) => ({
        name: s.staffName!.trim(),
        time: s.start && s.end ? `${s.start}–${s.end}` : "",
      }));
    const checkedNames = pointRecords
      .filter((r) => r.date === selectedAdminDate)
      .map((r) => ({ name: r.staffName.trim(), time: "" }));

    const map = new Map<string, string>();
    namesFromShift.forEach((item) => map.set(item.name, item.time));
    checkedNames.forEach((item) => {
      if (!map.has(item.name)) map.set(item.name, item.time);
    });
    return Array.from(map.entries()).map(([name, time]) => ({ name, time }));
  }, [allRoomShifts, myShifts, pointRecords, selectedAdminDate]);

  const targetPointUnit = doubleDays.includes(selectedAdminDate) ? 2 : 1;

  const toggleCheckedIn = async (staffName: string) => {
    if (!isAdmin || !staffName.trim()) return;
    const clean = staffName.trim();
    const docId = `${selectedAdminDate}_${clean}`;
    const exists = pointRecords.some((r) => r.id === docId);
    if (exists) {
      await deleteDoc(doc(db, "rooms", roomId, "pointAttendance", docId));
    } else {
      await setDoc(doc(db, "rooms", roomId, "pointAttendance", docId), {
        date: selectedAdminDate,
        staffName: clean,
        points: targetPointUnit,
      });
    }
  };

  const addDoubleDay = async () => {
    if (!isAdmin || !newDoubleDate || doubleDays.includes(newDoubleDate)) return;
    const next = [...doubleDays, newDoubleDate].sort();
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
    setNewDoubleDate("");
  };

  const removeDoubleDay = async (target: string) => {
    if (!isAdmin) return;
    const next = doubleDays.filter((d) => d !== target);
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
  };

  const shiftMonth = (delta: number) => {
    const [y, m] = adminMonth.split("-").map(Number);
    const dt = new Date(y, m - 1 + delta, 1);
    setAdminMonth(`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`);
  };

  const currentYear = String(now.getFullYear());
  const ytdPay = myShifts
    .filter((s) => s.date.startsWith(currentYear))
    .reduce((acc, s) => acc + (Number(s.pay) || 0), 0);
  const fuyoRatio = Math.min(100, Math.round((ytdPay / fuyoLimit) * 100));

  return (
    <div className="bonus-stack">
      {toast && <div className="notice-banner">{toast}</div>}

      {isAdmin ? (
        <section className="panel app-card">
          <div className="card-header-row">
            <h2>出勤チェック</h2>
            <div className="month-stepper">
              <button type="button" className="icon-pill-btn" onClick={() => shiftMonth(-1)}>‹</button>
              <span>{adminMonth.replace("-", "/")}</span>
              <button type="button" className="icon-pill-btn" onClick={() => shiftMonth(1)}>›</button>
            </div>
          </div>

          <div className="calendar-grid">
            {["日", "月", "火", "水", "木", "金", "土"].map((w) => (
              <div key={w} className="calendar-weekday">{w}</div>
            ))}
            {calendarCells.map((dateStr, i) => {
              if (!dateStr) return <div key={`empty-${i}`} />;
              const isSelected = dateStr === selectedAdminDate;
              const isDouble = doubleDays.includes(dateStr);
              const isBonus = isWeekendOrHoliday(dateStr) || isDouble;
              const checkedCount = pointRecords.filter((r) => r.date === dateStr).length;
              return (
                <button
                  key={dateStr}
                  type="button"
                  onClick={() => setSelectedAdminDate(dateStr)}
                  className={`calendar-day ${isBonus ? "has-shift" : ""} ${isSelected ? "selected" : ""}`}
                >
                  <span>{Number(dateStr.slice(8))}</span>
                  {isDouble ? (
                    <span className="mini-dot double">×2</span>
                  ) : isBonus ? (
                    <span className="mini-dot">+1</span>
                  ) : null}
                  {checkedCount > 0 && <span className="checked-pill">{checkedCount}名</span>}
                </button>
              );
            })}
          </div>

          <div className="day-sheet">
            <div className="card-header-row" style={{ marginBottom: "10px" }}>
              <strong>{selectedAdminDate.slice(5).replace("-", "/")} の出勤</strong>
              <span className="status-chip">+{targetPointUnit}pt</span>
            </div>

            {scheduledStaffForDay.length > 0 && (
              <div className="staff-check-list">
                {scheduledStaffForDay.map(({ name, time }) => {
                  const isChecked = pointRecords.some((r) => r.id === `${selectedAdminDate}_${name}`);
                  return (
                    <div key={name} className={`staff-check-row ${isChecked ? "is-checked" : ""}`}>
                      <div>
                        <span className="staff-name">{name}</span>
                        {time && <span className="staff-time">{time}</span>}
                      </div>
                      <button
                        type="button"
                        className={isChecked ? "check-btn active" : "check-btn"}
                        onClick={() => void toggleCheckedIn(name)}
                      >
                        {isChecked ? "出勤済み ✓" : "出勤済み"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="inline-add-row">
              <input
                type="text"
                placeholder="代打スタッフ名を追加"
                value={extraSubName}
                onChange={(e) => setExtraSubName(e.target.value)}
              />
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  if (extraSubName.trim()) {
                    void toggleCheckedIn(extraSubName.trim());
                    setExtraSubName("");
                  }
                }}
              >
                追加
              </button>
            </div>
          </div>

          <div className="divider-section">
            <div className="card-header-row" style={{ marginBottom: "8px" }}>
              <span className="sub-label">ポイント2倍デー</span>
            </div>
            <div className="inline-add-row">
              <input
                type="date"
                value={newDoubleDate}
                onChange={(e) => setNewDoubleDate(e.target.value)}
              />
              <button type="button" className="secondary-button" onClick={() => void addDoubleDay()}>
                指定
              </button>
            </div>
            {doubleDays.length > 0 && (
              <div className="chip-wrap">
                {doubleDays.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="tag-chip"
                    onClick={() => void removeDoubleDay(d)}
                  >
                    {d.slice(5).replace("-", "/")} ×2 ✕
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className="panel app-card">
          <div className="point-hero-row">
            <div>
              <div className="sub-label">今月の店舗ポイント</div>
              <div className="point-number">
                {currentPoints}<span>pt</span>
              </div>
            </div>
            <div className="point-actions">
              <button
                type="button"
                className={currentPoints >= 6 ? "reward-btn ready" : "reward-btn"}
                disabled={currentPoints < 6}
                onClick={() => void handleRedeem("ドリンクS", 6)}
              >
                🥤 6pt ドリンクS
              </button>
              <button
                type="button"
                className={currentPoints >= 9 ? "reward-btn ready" : "reward-btn"}
                disabled={currentPoints < 9}
                onClick={() => void handleRedeem("1セット券", 9)}
              >
                🎟 9pt 1セット券
              </button>
            </div>
          </div>

          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${ptProgress}%` }} />
          </div>
          <div className="point-meta-row">
            <span>土日祝 +1pt / 特定日 +2pt</span>
            <span>引換でリセット・翌月繰越なし</span>
          </div>

          {redeemHistory.length > 0 && (
            <div className="redeem-log">
              {redeemHistory.map((h, i) => (
                <span key={i}>✓ {h}</span>
              ))}
            </div>
          )}

          <button
            type="button"
            className="accordion-toggle"
            onClick={() => setShowMoreTools(!showMoreTools)}
          >
            <span>扶養目安・カレンダー書き出し</span>
            <span>{showMoreTools ? "▲" : "▼"}</span>
          </button>

          {showMoreTools && (
            <div className="accordion-body">
              <div className="card-header-row" style={{ marginBottom: "6px" }}>
                <span className="sub-label">{currentYear}年 累計 ¥{ytdPay.toLocaleString()}</span>
                <select
                  value={fuyoLimit}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setFuyoLimit(val);
                    void setDoc(
                      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
                      { fuyoLimit: val },
                      { merge: true }
                    );
                  }}
                  className="compact-select"
                >
                  <option value={1030000}>103万枠</option>
                  <option value={1060000}>106万枠</option>
                  <option value={1300000}>130万枠</option>
                </select>
              </div>
              <div className="progress-track" style={{ marginBottom: "10px" }}>
                <div
                  className="progress-fill"
                  style={{
                    width: `${fuyoRatio}%`,
                    background: fuyoRatio >= 90 ? "#ef4444" : undefined,
                  }}
                />
              </div>
              <button
                type="button"
                className="secondary-button"
                style={{ width: "100%" }}
                onClick={() => downloadShiftsICS(myShifts, "KAWATTE")}
              >
                カレンダーに追加 (.ics)
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
