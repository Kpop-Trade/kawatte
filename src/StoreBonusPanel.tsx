import { useEffect, useState } from "react";
import { doc, onSnapshot, setDoc } from "firebase/firestore";
import { db } from "./firebase";

export interface ShiftLite {
  id?: string;
  date: string;
  start?: string;
  end?: string;
  staffName?: string;
  pay?: number;
}

// 日本の主要祝日判定（固定祝日・ハッピーマンデー・春分秋分概算・振替休日）
export function isJapaneseHoliday(dateStr: string): boolean {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay();
  const nthMonday = Math.floor((d - 1) / 7) + 1;

  const fixed: Record<string, boolean> = {
    "1-1": true,
    "2-11": true,
    "2-23": true,
    "4-29": true,
    "5-3": true,
    "5-4": true,
    "5-5": true,
    "8-11": true,
    "11-3": true,
    "11-23": true,
  };
  if (fixed[`${m}-${d}`]) return true;
  if (dow === 1 && m === 1 && nthMonday === 2) return true; // 成人の日
  if (dow === 1 && m === 7 && nthMonday === 3) return true; // 海の日
  if (dow === 1 && m === 9 && nthMonday === 3) return true; // 敬老の日
  if (dow === 1 && m === 10 && nthMonday === 2) return true; // スポーツの日
  const vernal = Math.floor(20.8431 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  const autumnal = Math.floor(23.2488 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
  if (m === 3 && d === vernal) return true;
  if (m === 9 && d === autumnal) return true;

  // 振替休日（前日が日曜かつ祝日）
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
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//KAWATTE//Shift Calendar//JP",
    "CALSCALE:GREGORIAN",
  ];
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
      `SUMMARY:バイトシフト (${roomName || "KAWATTE"})`,
      `DESCRIPTION:勤務時間 ${s.start || ""}〜${s.end || ""}`,
      "END:VEVENT"
    );
  });
  lines.push("END:VCALENDAR");
  const blob = new Blob([lines.join("\r\n")], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `kawatte-shifts.ics`;
  a.click();
  URL.revokeObjectURL(url);
}

export function StoreBonusAndToolsPanel({
  roomId,
  userId,
  userName,
  isAdmin,
  myShifts,
}: {
  roomId: string;
  userId: string;
  userName: string;
  isAdmin: boolean;
  myShifts: ShiftLite[];
}) {
  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

  const [doubleDays, setDoubleDays] = useState<string[]>([]);
  const [newDoubleDate, setNewDoubleDate] = useState("");
  const [redeemedCount, setRedeemedCount] = useState(0);
  const [redeemHistory, setRedeemHistory] = useState<string[]>([]);
  const [okDates, setOkDates] = useState<string[]>([]);
  const [okDateInput, setOkDateInput] = useState("");
  const [closingDay, setClosingDay] = useState<"end" | "15" | "20">("end");
  const [fuyoLimit, setFuyoLimit] = useState<number>(1030000);
  const [urgentTags, setUrgentTags] = useState<string[]>([]);
  const [partialNote, setPartialNote] = useState("");
  const [toast, setToast] = useState("");

  useEffect(() => {
    if (!roomId) return;
    const unsubRoom = onSnapshot(doc(db, "rooms", roomId, "extras", "config"), (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        setDoubleDays(Array.isArray(d.doubleDays) ? d.doubleDays : []);
      }
    });
    return () => unsubRoom();
  }, [roomId]);

  useEffect(() => {
    if (!roomId || !userId) return;
    const unsubUser = onSnapshot(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      (snap) => {
        if (snap.exists()) {
          const d = snap.data();
          setRedeemedCount(Number(d.redeemedCount || 0));
          setRedeemHistory(Array.isArray(d.redeemHistory) ? d.redeemHistory : []);
          setOkDates(Array.isArray(d.okDates) ? d.okDates : []);
          if (d.closingDay) setClosingDay(d.closingDay);
          if (d.fuyoLimit) setFuyoLimit(Number(d.fuyoLimit));
        } else {
          setRedeemedCount(0);
          setRedeemHistory([]);
        }
      }
    );
    return () => unsubUser();
  }, [roomId, userId, currentMonth]);

  // 当月（翌月持ち越しなし）の土日祝・特定日2倍ポイント計算
  const monthShifts = myShifts.filter((s) => s.date.startsWith(currentMonth));
  let earnedPoints = 0;
  const breakdown: { date: string; pts: number; reason: string }[] = [];
  for (const s of monthShifts) {
    const isDouble = doubleDays.includes(s.date);
    const isHolidayOrWe = isWeekendOrHoliday(s.date);
    if (isDouble) {
      earnedPoints += 2;
      breakdown.push({ date: s.date, pts: 2, reason: "特定日2倍" });
    } else if (isHolidayOrWe) {
      earnedPoints += 1;
      breakdown.push({ date: s.date, pts: 1, reason: "土日祝in" });
    }
  }
  // 引き換え後はポイント消滅
  const currentPoints = redeemedCount > 0 ? 0 : earnedPoints;

  const handleRedeem = async (rewardLabel: string, requiredPt: number) => {
    if (currentPoints < requiredPt) return;
    const nextHistory = [
      ...redeemHistory,
      `${new Date().toLocaleDateString("ja-JP")}：${rewardLabel}（${requiredPt}pt利用 → 残pt消滅）`,
    ];
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { redeemedCount: redeemedCount + 1, redeemHistory: nextHistory },
      { merge: true }
    );
    setToast(`「${rewardLabel}」と引き換えました！ルールに基づき当月ポイントは0ptにリセットされました。`);
  };

  const addDoubleDay = async () => {
    if (!newDoubleDate || doubleDays.includes(newDoubleDate)) return;
    const next = [...doubleDays, newDoubleDate].sort();
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
    setNewDoubleDate("");
    setToast(`${newDoubleDate} をポイント2倍デーに登録しました。`);
  };

  const removeDoubleDay = async (target: string) => {
    const next = doubleDays.filter((d) => d !== target);
    await setDoc(doc(db, "rooms", roomId, "extras", "config"), { doubleDays: next }, { merge: true });
  };

  const toggleOkDate = async () => {
    if (!okDateInput) return;
    const next = okDates.includes(okDateInput)
      ? okDates.filter((d) => d !== okDateInput)
      : [...okDates, okDateInput].sort();
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { okDates: next, staffName: userName },
      { merge: true }
    );
    setOkDateInput("");
    setToast("出勤OK日を登録しました。");
  };

  const saveSalaryPrefs = async (nextClosing: "end" | "15" | "20", nextLimit: number) => {
    setClosingDay(nextClosing);
    setFuyoLimit(nextLimit);
    await setDoc(
      doc(db, "rooms", roomId, "extras", `user_${userId}_${currentMonth}`),
      { closingDay: nextClosing, fuyoLimit: nextLimit },
      { merge: true }
    );
  };

  // 年間累計給与見込み（扶養ゲージ用）
  const currentYear = String(now.getFullYear());
  const ytdPay = myShifts
    .filter((s) => s.date.startsWith(currentYear))
    .reduce((acc, s) => acc + (Number(s.pay) || 0), 0);
  const fuyoRatio = Math.min(100, Math.round((ytdPay / fuyoLimit) * 100));

  return (
    <div style={{ marginTop: "14px" }}>
      {toast && <div className="notice-banner">{toast}</div>}


      {/* 当日のアップ時間変更・担当者交代クイック反映 */}
      <section className="panel">
        <span className="eyebrow">REALTIME SHIFT ADJUSTMENT</span>
        <h2>⏱ 当日のアップ時間変更・交代反映</h2>
        <p>
          急な早上がり・残業（アップ時間変更）や当日の人交代を反映すると、<strong>給与見込み</strong>と<strong>土日祝・特定日ポイント（実際に出勤した人へ付与）</strong>が自動で再計算されます。
        </p>
        <QuickShiftAdjuster roomId={roomId} userId={userId} userName={userName} />
      </section>

      {/* 店舗独自：土日祝＆特定日2倍ポイントカード */}
      <section className="panel">
        <span className="eyebrow">STORE POINT REWARD（当月限定・持ち越しなし）</span>
        <h2>✨ 土日祝＆特定日2倍ポイント</h2>
        <p>
          土日祝の出勤で <strong>+1pt</strong>、店舗指定の特定日は <strong>+2pt</strong>！
          <br />
          <strong>6pt</strong> で「🥤ドリンクS」、<strong>9pt</strong> で「🎟1セット引換券」と交換できます（※引き換え後にpt消滅・翌月持ち越しなし）。
        </p>

        <div
          style={{
            display: "flex",
            alignItems: "baseline",
            justifyContent: "space-between",
            padding: "14px 16px",
            borderRadius: "16px",
            background: "linear-gradient(135deg, rgba(37,99,235,0.12), rgba(59,130,246,0.06))",
            marginBottom: "12px",
          }}
        >
          <div>
            <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
              {currentMonth} の保有ポイント
            </div>
            <div style={{ fontSize: "30px", fontWeight: 900, color: "#1d4ed8" }}>
              {currentPoints} <span style={{ fontSize: "15px" }}>pt</span>
            </div>
          </div>
          <div style={{ textAlign: "right", fontSize: "12px", color: "#475569" }}>
            {redeemedCount > 0 ? (
              <span>今月は引換済み（pt消滅済）</span>
            ) : currentPoints >= 9 ? (
              <span>🎉 9pt達成！1セット引換券OK</span>
            ) : currentPoints >= 6 ? (
              <span>🎉 6pt達成！ドリンクS OK（あと{9 - currentPoints}ptで1セット）</span>
            ) : (
              <span>ドリンクSまであと {6 - currentPoints}pt</span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "12px" }}>
          <button
            type="button"
            className={currentPoints >= 6 ? "primary-button" : "secondary-button"}
            disabled={currentPoints < 6}
            onClick={() => void handleRedeem("ドリンクS 引換券", 6)}
          >
            🥤 6ptでドリンクSと交換
          </button>
          <button
            type="button"
            className={currentPoints >= 9 ? "primary-button" : "secondary-button"}
            disabled={currentPoints < 9}
            onClick={() => void handleRedeem("1セット引換券", 9)}
          >
            🎟 9ptで1セット引換券と交換
          </button>
        </div>

        {breakdown.length > 0 && (
          <div style={{ fontSize: "12px", color: "#475569", marginBottom: "8px" }}>
            <strong>今月の獲得内訳：</strong>
            {breakdown.map((b) => `${b.date.slice(5)} (${b.reason} +${b.pts}pt)`).join(" / ")}
          </div>
        )}

        {redeemHistory.length > 0 && (
          <div style={{ fontSize: "12px", color: "#059669", fontWeight: 700 }}>
            {redeemHistory.map((h, i) => (
              <div key={i}>✔ {h}</div>
            ))}
          </div>
        )}

        {isAdmin && (
          <div style={{ marginTop: "14px", paddingTop: "12px", borderTop: "1px solid rgba(148,163,184,0.25)" }}>
            <h3>👑 管理者設定：ポイント2倍デー（特定日）指定</h3>
            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <input
                type="date"
                value={newDoubleDate}
                onChange={(e) => setNewDoubleDate(e.target.value)}
                style={{ marginBottom: 0 }}
              />
              <button type="button" className="primary-button" onClick={() => void addDoubleDay()} style={{ whiteSpace: "nowrap" }}>
                ＋ 2倍日追加
              </button>
            </div>
            {doubleDays.length > 0 && (
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                {doubleDays.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="secondary-button"
                    style={{ padding: "5px 10px", fontSize: "12px" }}
                    onClick={() => void removeDoubleDay(d)}
                  >
                    🔥 {d} (×2) ✕
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 扶養内累計メーター＆締め日カスタム＆カレンダー連携 */}
      <section className="panel">
        <span className="eyebrow">SALARY & CALENDAR TOOLS</span>
        <h2>📊 扶養累計メーター・締め日・カレンダー連携</h2>

        <div className="field-grid">
          <div>
            <label>給与締め日カスタム</label>
            <select
              value={closingDay}
              onChange={(e) => void saveSalaryPrefs(e.target.value as "end" | "15" | "20", fuyoLimit)}
            >
              <option value="end">月末締め</option>
              <option value="15">毎月15日締め</option>
              <option value="20">毎月20日締め</option>
            </select>
          </div>
          <div>
            <label>扶養上限ライン</label>
            <select
              value={fuyoLimit}
              onChange={(e) => void saveSalaryPrefs(closingDay, Number(e.target.value))}
            >
              <option value={1030000}>103万円の壁</option>
              <option value={1060000}>106万円の壁</option>
              <option value={1300000}>130万円の壁</option>
            </select>
          </div>
        </div>

        <div style={{ marginBottom: "12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", fontWeight: 700, marginBottom: "4px" }}>
            <span>{currentYear}年 累計見込み：¥{ytdPay.toLocaleString()}</span>
            <span>残り枠：¥{Math.max(0, fuyoLimit - ytdPay).toLocaleString()}</span>
          </div>
          <div style={{ height: "10px", borderRadius: "999px", background: "rgba(148,163,184,0.25)", overflow: "hidden" }}>
            <div
              style={{
                width: `${fuyoRatio}%`,
                height: "100%",
                background: fuyoRatio >= 90 ? "#dc2626" : "linear-gradient(90deg, #2563eb, #38bdf8)",
                transition: "width 0.4s ease",
              }}
            />
          </div>
        </div>

        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            className="secondary-button"
            onClick={() => downloadShiftsICS(monthShifts, "KAWATTE")}
          >
            📅 iPhone/Googleカレンダーへ一括登録 (.ics)
          </button>
        </div>
      </section>

      {/* 出勤OK日登録＆代打募集タグ・部分交代メモ */}
      <section className="panel">
        <span className="eyebrow">SHIFT MATCHING BOOST</span>
        <h2>🙋 出勤OK日登録＆急募・部分交代サポート</h2>
        <label>代打に入れる日（出勤OK日）を登録</label>
        <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "10px" }}>
          <input
            type="date"
            value={okDateInput}
            onChange={(e) => setOkDateInput(e.target.value)}
            style={{ marginBottom: 0 }}
          />
          <button type="button" className="primary-button" onClick={() => void toggleOkDate()} style={{ whiteSpace: "nowrap" }}>
            出勤OK登録
          </button>
        </div>
        {okDates.length > 0 && (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "12px" }}>
            {okDates.map((d) => (
              <span key={d} className="shift-badge" style={{ fontSize: "12px", padding: "4px 8px" }}>
                🙆 {d} 出勤OK
              </span>
            ))}
          </div>
        )}

        <label>代打募集時の急募・お礼タグ＆部分交代メモ（クリップボードコピー用）</label>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" }}>
          {["🔥 急募", "☕ ジュースおごり", "🍰 お菓子お礼", "⏰ 前半のみ可", "🌙 後半のみ可"].map((tag) => {
            const active = urgentTags.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                className={active ? "primary-button" : "secondary-button"}
                style={{ padding: "6px 10px", fontSize: "12px" }}
                onClick={() =>
                  setUrgentTags(active ? urgentTags.filter((t) => t !== tag) : [...urgentTags, tag])
                }
              >
                {tag}
              </button>
            );
          })}
        </div>
        <div style={{ display: "flex", gap: "8px" }}>
          <input
            type="text"
            placeholder="例：19:00〜22:00の後半だけでも助かります！"
            value={partialNote}
            onChange={(e) => setPartialNote(e.target.value)}
            style={{ marginBottom: 0 }}
          />
          <button
            type="button"
            className="secondary-button"
            style={{ whiteSpace: "nowrap" }}
            onClick={() => {
              const text = `${urgentTags.join(" ")} ${partialNote}`.trim();
              if (text && navigator.clipboard) {
                void navigator.clipboard.writeText(text);
                setToast("募集タグ・部分交代メモをコピーしました！募集欄に貼り付けできます。");
              }
            }}
          >
            コピー
          </button>
        </div>
      </section>
    </div>
  );
}


function QuickShiftAdjuster({
  roomId,
  userId,
  userName,
}: {
  roomId: string;
  userId: string;
  userName: string;
}) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const [targetDate, setTargetDate] = useState(todayStr);
  const [changeType, setChangeType] = useState<"time" | "swap_in" | "swap_out">("time");
  const [newStart, setNewStart] = useState("17:00");
  const [newEnd, setNewEnd] = useState("22:00");
  const [partnerName, setPartnerName] = useState("");
  const [savedMsg, setSavedMsg] = useState("");

  const applyAdjustment = async () => {
    const adjId = `adj_${targetDate}_${userId}`;
    await setDoc(
      doc(db, "rooms", roomId, "extras", adjId),
      {
        date: targetDate,
        userId,
        userName,
        changeType,
        start: newStart,
        end: newEnd,
        partnerName,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    if (changeType === "time") {
      setSavedMsg(`${targetDate} の勤務時間を ${newStart}〜${newEnd} に更新しました。`);
    } else if (changeType === "swap_in") {
      setSavedMsg(`${targetDate} の代打出勤（${partnerName || "交代相手"}の代わり）を反映しました！土日祝ポイント対象に加算されます。`);
    } else {
      setSavedMsg(`${targetDate} の交代休み（${partnerName || "代打スタッフ"}へ引継）を反映しました。`);
    }
  };

  return (
    <div>
      {savedMsg && <div className="notice-banner">{savedMsg}</div>}
      <div className="field-grid">
        <div>
          <label>対象日（当日・直近）</label>
          <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
        </div>
        <div>
          <label>変更内容</label>
          <select value={changeType} onChange={(e) => setChangeType(e.target.value as "time" | "swap_in" | "swap_out")}>
            <option value="time">⏱ アップ時間変更（早上がり・残業）</option>
            <option value="swap_in">🙋 自分が代打で入った（出勤追加）</option>
            <option value="swap_out">🔄 他の人に代わってもらった（休み）</option>
          </select>
        </div>
      </div>

      {changeType === "time" ? (
        <div className="field-grid">
          <div>
            <label>変更後のイン時間</label>
            <input type="time" value={newStart} onChange={(e) => setNewStart(e.target.value)} />
          </div>
          <div>
            <label>変更後のアップ時間</label>
            <input type="time" value={newEnd} onChange={(e) => setNewEnd(e.target.value)} />
          </div>
        </div>
      ) : (
        <div className="field-grid">
          <div>
            <label>{changeType === "swap_in" ? "誰の代打で入ったか" : "誰に代わってもらったか"}</label>
            <input
              type="text"
              placeholder="スタッフ名を入力"
              value={partnerName}
              onChange={(e) => setPartnerName(e.target.value)}
            />
          </div>
          <div>
            <label>実際の勤務時間（アップ時間）</label>
            <input
              type="text"
              placeholder="例: 17:00〜22:00"
              value={`${newStart}〜${newEnd}`}
              onChange={(e) => {
                const [s, en] = e.target.value.split("〜");
                if (s) setNewStart(s);
                if (en) setNewEnd(en);
              }}
            />
          </div>
        </div>
      )}

      <button type="button" className="primary-button" onClick={() => void applyAdjustment()}>
        変更を確定して給与・ポイントに反映
      </button>
    </div>
  );
}
