import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { auth, authPersistenceReady, db, functions, googleProvider } from "./firebase";
import { isRoomAdmin } from "./roomAccess";
import type { ParsedShift } from "./shiftParser";

type AppTab = "calendar" | "requests" | "settings" | "admin-requests" | "admin-import" | "admin-room";

interface Profile {
  nickname: string;
  displayName: string;
  hourlyWage: number;
  nightPremium: boolean;
  transportPerShift: number;
}

interface Room {
  id: string;
  name: string;
  ownerUid: string;
  memberUids: string[];
  adminUids?: string[];
}

interface Shift {
  id: string;
  uid: string;
  date: string;
  start: string;
  end: string;
  staffName?: string;
  source: "import" | "cover";
  requestId?: string;
  memo?: string;
}

interface ShiftRequest {
  id: string;
  roomId: string;
  ownerUid: string;
  date: string;
  start: string;
  end: string;
  totalSlots: number;
  assignedUids: string[];
  status: "open" | "closed";
  memo: string;
  kind: "opening" | "cover";
}

const emptyProfile: Profile = {
  nickname: "",
  displayName: "",
  hourlyWage: 1200,
  nightPremium: true,
  transportPerShift: 0,
};

function describeError(reason: unknown, fallback: string) {
  const message = reason instanceof Error ? reason.message : "";
  if (/insufficient permissions|permission-denied/i.test(message)) {
    return "参加に必要な権限がありませんでした。通信を確認して、もう一度お試しください。";
  }
  return message || fallback;
}

function readableImportError(reason: unknown, fallback: string) {
  const message = reason instanceof Error ? reason.message : "";
  if (/internal \[0\]|failed to fetch|networkerror|network error/i.test(message)) {
    return "AI解析サーバーに接続できませんでした。通信を確認して、もう一度お試しください。";
  }
  if (/not-found \[404\]|functions\/not-found/i.test(message)) {
    return "AI解析機能の準備が終わっていません。しばらくしてからもう一度お試しください。";
  }
  return message || fallback;
}

const localDateKey = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const today = () => localDateKey(new Date());
const formatYen = (amount: number) =>
  new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 }).format(
    Math.round(amount),
  );
const normalizeName = (value: string) => value.toLocaleLowerCase().replace(/[\s　]/g, "");
const isValidShiftRow = (shift: ParsedShift) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shift.date)) return false;
  const date = new Date(`${shift.date}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== shift.date) return false;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.start)
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.end)
    && Boolean(shift.staffName.trim());
};

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function durationAndNightMinutes(shift: Shift): { minutes: number; nightMinutes: number } {
  const start = new Date(`${shift.date}T${shift.start}:00`);
  const end = new Date(`${shift.date}T${shift.end}:00`);
  if (end <= start) end.setDate(end.getDate() + 1);
  const minutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  let nightMinutes = 0;
  for (let minute = 0; minute < minutes; minute += 1) {
    const time = new Date(start.getTime() + minute * 60_000);
    if (time.getHours() >= 22 || time.getHours() < 5) nightMinutes += 1;
  }
  return { minutes, nightMinutes };
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile>(emptyProfile);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [requests, setRequests] = useState<ShiftRequest[]>([]);
  const [activeRoomId, setActiveRoomId] = useState("");
  const [tab, setTab] = useState<AppTab>("calendar");
  const [loading, setLoading] = useState(true);
  const [roomsLoaded, setRoomsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [roomName, setRoomName] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [requestDate, setRequestDate] = useState(today());
  const [requestStart, setRequestStart] = useState("18:00");
  const [requestEnd, setRequestEnd] = useState("22:00");
  const [requestSlots, setRequestSlots] = useState(1);
  const [requestMemo, setRequestMemo] = useState("");
  const [month, setMonth] = useState(() => new Date());
  const [selectedDate, setSelectedDate] = useState(today());
  const [parsed, setParsed] = useState<ParsedShift[]>([]);
  const [fileName, setFileName] = useState("");
  const [fileBusy, setFileBusy] = useState(false);
  const [fileProgress, setFileProgress] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);

  useEffect(() => {
    let active = true;
    let unsubscribe = () => {};
    void authPersistenceReady.then(() => {
      if (!active) return;
      unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
        if (!active) return;
        setRoomsLoaded(false);
        setUser(currentUser);
        setLoading(true);
        setError("");
        if (!currentUser) {
          setLoading(false);
          return;
        }

        try {
          const profileRef = doc(db, "kawatte_users", currentUser.uid);
          const snapshot = await getDoc(profileRef);
          if (!snapshot.exists()) {
            await setDoc(profileRef, {
              ...emptyProfile,
              displayName: currentUser.displayName ?? "",
              nickname: currentUser.displayName ?? currentUser.email?.split("@")[0] ?? "ユーザー",
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } else {
            const saved = snapshot.data();
            await setDoc(profileRef, {
              displayName: saved.displayName ?? currentUser.displayName ?? "",
              nickname: saved.nickname ?? currentUser.displayName ?? currentUser.email?.split("@")[0] ?? "ユーザー",
              hourlyWage: saved.hourlyWage ?? emptyProfile.hourlyWage,
              nightPremium: saved.nightPremium ?? emptyProfile.nightPremium,
              transportPerShift: saved.transportPerShift ?? emptyProfile.transportPerShift,
              updatedAt: serverTimestamp(),
            }, { merge: true });
          }
        } catch (reason) {
          if (active) {
            setError(describeError(reason, "ユーザープロフィールを読み込めませんでした。"));
          }
        } finally {
          if (active) setLoading(false);
        }
      }, (reason) => {
        if (active) {
          setError(`認証状態を復元できませんでした: ${reason.message}`);
          setLoading(false);
        }
      });
    }).catch((reason: unknown) => {
      if (active) {
        setError(reason instanceof Error ? reason.message : "ログイン状態を保存できませんでした。");
        setLoading(false);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!user) {
      setProfile(emptyProfile);
      setRooms([]);
      setShifts([]);
      setRequests([]);
      setActiveRoomId("");
      return;
    }

    const unsubscribers = [
      onSnapshot(doc(db, "kawatte_users", user.uid), (snapshot) => {
        if (snapshot.exists()) {
          const saved = snapshot.data();
          setProfile({
            nickname: saved.nickname ?? emptyProfile.nickname,
            displayName: saved.displayName ?? emptyProfile.displayName,
            hourlyWage: saved.hourlyWage ?? emptyProfile.hourlyWage,
            nightPremium: saved.nightPremium ?? emptyProfile.nightPremium,
            transportPerShift: saved.transportPerShift ?? emptyProfile.transportPerShift,
          });
        }
      }, (reason) => setError(`プロフィール同期エラー: ${reason.message}`)),
      onSnapshot(
        query(collection(db, "kawatte_rooms"), where("memberUids", "array-contains", user.uid)),
        (snapshot) => {
          setRooms(snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as Room));
          setRoomsLoaded(true);
        },
        (reason) => {
          setError(`ルーム同期エラー: ${reason.message}`);
          setRoomsLoaded(true);
        },
      ),
      onSnapshot(
        query(collection(db, "kawatte_shifts"), where("uid", "==", user.uid)),
        (snapshot) => setShifts(snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as Shift)),
        (reason) => setError(`シフト同期エラー: ${reason.message}`),
      ),
    ];
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [user]);

  useEffect(() => {
    if (!activeRoomId) {
      setRequests([]);
      return;
    }
    return onSnapshot(
      query(collection(db, "kawatte_requests"), where("roomId", "==", activeRoomId)),
      (snapshot) => setRequests(
        snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }) as ShiftRequest),
      ),
      (reason) => setError(`募集同期エラー: ${reason.message}`),
    );
  }, [activeRoomId]);

  useEffect(() => {
    if (rooms.length && !rooms.some((room) => room.id === activeRoomId)) {
      setActiveRoomId(rooms[0]!.id);
    }
  }, [rooms, activeRoomId]);

  const activeRoom = rooms.find((room) => room.id === activeRoomId);
  const canManageActiveRoom = isRoomAdmin(activeRoom, user?.uid);
  const adminRooms = rooms.filter((room) => isRoomAdmin(room, user?.uid));
  const isAdminView = tab.startsWith("admin-");
  const currentMonth = monthKey(month);
  const monthlyShifts = shifts.filter((shift) => shift.date.startsWith(currentMonth));
  const monthlyPay = useMemo(() => {
    const totals = monthlyShifts.reduce(
      (result, shift) => {
        const { minutes, nightMinutes } = durationAndNightMinutes(shift);
        result.minutes += minutes;
        result.nightMinutes += nightMinutes;
        return result;
      },
      { minutes: 0, nightMinutes: 0 },
    );
    const total = (totals.minutes / 60) * profile.hourlyWage
      + (profile.nightPremium ? (totals.nightMinutes / 60) * profile.hourlyWage * 0.25 : 0)
      + monthlyShifts.length * profile.transportPerShift;
    return { ...totals, total };
  }, [monthlyShifts, profile.hourlyWage, profile.nightPremium, profile.transportPerShift]);

  useEffect(() => {
    if (isAdminView && !canManageActiveRoom) setTab("calendar");
  }, [isAdminView, canManageActiveRoom]);

  const runAction = async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (successMessage) setNotice(successMessage);
    } catch (reason) {
      setError(describeError(reason, "処理に失敗しました。"));
    } finally {
      setBusy(false);
    }
  };

  const openAdminView = () => {
    const room = adminRooms[0];
    if (!room) {
      setError("管理者権限のある店舗がありません。");
      return;
    }
    setActiveRoomId(room.id);
    setTab("admin-requests");
  };

  const handleLogin = () => runAction(async () => {
    googleProvider.setCustomParameters({ prompt: "select_account" });
    await signInWithPopup(auth, googleProvider);
  });

  const createRoom = (event: FormEvent) => {
    event.preventDefault();
    if (!user || !roomName.trim()) return;
    void runAction(async () => {
      const roomRef = doc(collection(db, "kawatte_rooms"));
      await setDoc(roomRef, {
        name: roomName.trim(),
        ownerUid: user.uid,
        memberUids: [user.uid],
        adminUids: [],
        createdAt: serverTimestamp(),
      });
      setRoomName("");
      setActiveRoomId(roomRef.id);
    }, "ルームを作成しました。招待コードを共有してください。");
  };

  const joinRoom = (event: FormEvent) => {
    event.preventDefault();
    if (!user || !joinCode.trim()) return;
    void runAction(async () => {
      const roomId = joinCode.trim();
      const roomRef = doc(db, "kawatte_rooms", roomId);
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(roomRef);
        if (!snapshot.exists()) throw new Error("その招待コードのルームが見つかりません。");
        const memberUids = Array.isArray(snapshot.data().memberUids)
          ? snapshot.data().memberUids as string[]
          : [];
        if (!memberUids.includes(user.uid)) {
          transaction.update(roomRef, { memberUids: [...memberUids, user.uid] });
        }
      });
      setActiveRoomId(roomId);
      setJoinCode("");
    }, "ルームに参加しました。");
  };

  const createRequest = (event: FormEvent) => {
    event.preventDefault();
    if (!user || !activeRoom) return;
    if (!canManageActiveRoom) {
      setError("不足枠の募集を作成できるのはルーム作成者か指定された管理者のみです。");
      return;
    }
    if (requestEnd === requestStart) {
      setError("開始時刻と終了時刻が同じです。");
      return;
    }
    void runAction(async () => {
      await setDoc(doc(collection(db, "kawatte_requests")), {
        roomId: activeRoom.id,
        ownerUid: user.uid,
        requesterUid: user.uid,
        kind: "opening",
        date: requestDate,
        start: requestStart,
        end: requestEnd,
        totalSlots: Math.max(1, requestSlots),
        assignedUids: [],
        status: "open",
        memo: requestMemo.trim(),
        createdAt: serverTimestamp(),
      });
      setRequestMemo("");
    }, "不足枠の募集を作成しました。");
  };

  const setRoomAdmin = (memberUid: string, makeAdmin: boolean) => {
    if (!user || !activeRoom || activeRoom.ownerUid !== user.uid) return;
    if (!activeRoom.memberUids.includes(memberUid)) {
      setError("このルームのメンバーだけを管理者に指定できます。");
      return;
    }

    const adminUids = new Set(activeRoom.adminUids ?? []);
    if (makeAdmin) adminUids.add(memberUid);
    else adminUids.delete(memberUid);
    void runAction(async () => {
      await setDoc(doc(db, "kawatte_rooms", activeRoom.id), {
        adminUids: [...adminUids],
      }, { merge: true });
    }, makeAdmin ? "ルーム管理者を追加しました。" : "ルーム管理者を解除しました。");
  };

  const closeRequest = (requestItem: ShiftRequest) => {
    if (!user || !activeRoom) return;
    if (!canManageActiveRoom) {
      setError("募集を終了できるのはルーム作成者か指定された管理者のみです。");
      return;
    }
    void runAction(async () => {
      await updateDoc(doc(db, "kawatte_requests", requestItem.id), { status: "closed" });
    }, "募集を終了しました。");
  };

  const acceptRequest = (requestItem: ShiftRequest) => {
    if (!user || !activeRoom) return;
    void runAction(async () => {
      const requestRef = doc(db, "kawatte_requests", requestItem.id);
      const shiftRef = doc(collection(db, "kawatte_shifts"));
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(requestRef);
        if (!snapshot.exists()) throw new Error("募集が見つかりません。");
        const data = snapshot.data();
        const assigned = data.assignedUids as string[];
        if (data.status !== "open" || assigned.length >= Number(data.totalSlots)) {
          throw new Error("この募集は終了しました。");
        }
        if (assigned.includes(user.uid)) throw new Error("この募集には参加済みです。");
        const updated = [...assigned, user.uid];
        transaction.update(requestRef, {
          assignedUids: arrayUnion(user.uid),
          status: updated.length >= Number(data.totalSlots) ? "closed" : "open",
        });
        transaction.set(shiftRef, {
          uid: user.uid,
          date: data.date,
          start: data.start,
          end: data.end,
          memo: data.memo ?? "",
          source: "cover",
          requestId: requestItem.id,
          createdAt: serverTimestamp(),
        });
      });
    }, requestItem.kind === "cover" ? "代打に応募しました。" : "シフトに応募しました。");
  };

  const saveProfile = (event: FormEvent) => {
    event.preventDefault();
    if (!user) return;
    void runAction(async () => {
      await setDoc(doc(db, "kawatte_users", user.uid), {
        nickname: profile.nickname,
        displayName: profile.displayName,
        hourlyWage: Math.max(0, Number(profile.hourlyWage) || 0),
        nightPremium: profile.nightPremium,
        transportPerShift: Math.max(0, Number(profile.transportPerShift) || 0),
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }, "設定を保存しました。");
  };

  const addParsedShifts = () => {
    if (!user || !canManageActiveRoom) {
      setError("シフトの登録はルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    const aliases = [profile.nickname, profile.displayName, user.displayName ?? ""]
      .map(normalizeName)
      .filter((name) => name.length >= 2);
    const matches = parsed.filter((item) => {
      const staffName = normalizeName(item.staffName);
      return aliases.some((alias) => staffName.includes(alias) || alias.includes(staffName));
    });
    if (!matches.length) {
      setError("名前が一致するシフトがありません。設定でニックネームを確認してください。");
      return;
    }
    if (matches.some((item) => !isValidShiftRow(item))) {
      setError("登録対象のシフトに不正な日付・時刻・名前があります。プレビューを修正してください。");
      return;
    }

    void runAction(async () => {
      const existing = new Set(shifts.map((shift) => `${shift.date}_${shift.start}_${shift.end}`));
      const unique = matches.filter((item) => {
        const key = `${item.date}_${item.start}_${item.end}`;
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      });
      if (!unique.length) {
        setNotice("一致するシフトはすべて登録済みです。");
        return;
      }
      for (let offset = 0; offset < unique.length; offset += 450) {
        const batch = writeBatch(db);
        unique.slice(offset, offset + 450).forEach((item) => {
          const shiftRef = doc(collection(db, "kawatte_shifts"));
          batch.set(shiftRef, {
            uid: user.uid,
            date: item.date,
            start: item.start,
            end: item.end,
            staffName: item.staffName,
            source: "import",
            createdAt: serverTimestamp(),
          });
        });
        await batch.commit();
      }
      setNotice(`${unique.length} 件のシフトを登録しました。`);
      setParsed([]);
    });
  };

  const loadFiles = async (selectedFiles: File[]) => {
    if (!selectedFiles.length) return;
    if (!canManageActiveRoom) {
      setError("シフト表の読み込みはルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    setSelectedFiles(selectedFiles);
    setFileName(selectedFiles.map((file) => file.name).join("、"));
    setFileBusy(true);
    setFileProgress("画像全体を準備しています...");
    setError("");
    setNotice("");
    setParsed([]);
    try {
      const { blobToBase64, prepareShiftSheetImages } = await import("./aiShiftSheet");
      const pages = await prepareShiftSheetImages(selectedFiles);
      if (!pages.length) {
        setNotice("解析できる画像がありません。");
        return;
      }

      const parsePage = httpsCallable<
        { mimeType: string; imageBase64: string },
        { shifts: Omit<ParsedShift, "sourceText">[] }
      >(functions, "parseShiftSheet");
      const extracted: ParsedShift[] = [];
      for (const [index, page] of pages.entries()) {
        setFileProgress(`Gemini AIで解析中 (${index + 1}/${pages.length}): ${page.name}`);
        const result = await parsePage({
          mimeType: page.blob.type,
          imageBase64: await blobToBase64(page.blob),
        });
        extracted.push(...result.data.shifts.map((shift) => ({
          ...shift,
          sourceText: page.name,
        })));
        setParsed([...extracted]);
      }

      if (!extracted.length) {
        setNotice("AIは勤務シフトを検出できませんでした。画像全体が鮮明か確認してください。");
      } else {
        setNotice(`Gemini AIが${extracted.length}件を抽出しました。確認・修正してから登録してください。`);
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "";
      const serverFailed = /internal \[0\]|functions\/|AI解析|not-found|unavailable|failed to fetch|network/i.test(message);
      if (!serverFailed) {
        setError(readableImportError(reason, "ファイルを解析できませんでした。"));
        return;
      }
      try {
        await loadFilesWithLocalOcr(selectedFiles, true);
      } catch (ocrReason) {
        setError(readableImportError(ocrReason, "ファイルを解析できませんでした。"));
      }
    } finally {
      setFileBusy(false);
      setFileProgress("");
    }
  };

  const loadFilesWithLocalOcr = async (files = selectedFiles, becauseAiFailed = false) => {
    if (!files.length) return;
    if (!canManageActiveRoom) {
      setError("シフト表の読み込みはルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    setFileBusy(true);
    setFileProgress(becauseAiFailed ? "AIに接続できなかったため、端末内で読み取っています..." : "ブラウザー内でOCRしています...");
    setError("");
    setNotice("");
    setParsed([]);
    try {
      const { readShiftFile } = await import("./shiftParser");
      const extracted: ParsedShift[] = [];
      for (const [index, file] of files.entries()) {
        setFileProgress(`${becauseAiFailed ? "端末内で読み取り中" : "ローカルOCR中"} (${index + 1}/${files.length}): ${file.name}`);
        const rows = await readShiftFile(file);
        extracted.push(...rows.map((row) => ({ ...row, sourceText: file.name })));
        setParsed([...extracted]);
      }
      if (!extracted.length) {
        setNotice(becauseAiFailed
          ? "AI解析に接続できず、端末内の読み取りでもシフトを検出できませんでした。"
          : "ローカルOCRでシフトを検出できませんでした。");
        if (becauseAiFailed) {
          setError("AI解析サーバーに接続できませんでした。時間をおいて再度お試しください。");
        }
      } else {
        setNotice(becauseAiFailed
          ? `AIに接続できなかったため、端末内で${extracted.length}件を読み取りました。内容を確認してから登録してください。`
          : `ローカル解析で${extracted.length}件を抽出しました。確認・修正してから登録してください。`);
      }
    } catch (reason) {
      setError(readableImportError(reason, becauseAiFailed ? "AI解析と端末内の読み取りに失敗しました。" : "ローカルOCRに失敗しました。"));
    } finally {
      setFileBusy(false);
      setFileProgress("");
    }
  };

  const updateParsedShift = (index: number, field: keyof ParsedShift, value: string) => {
    setParsed((rows) => rows.map((row, rowIndex) =>
      rowIndex === index ? { ...row, [field]: value } : row,
    ));
  };

  const addManualShiftRow = () => {
    setParsed((rows) => [
      ...rows,
      {
        date: today(),
        start: "09:00",
        end: "17:00",
        staffName: profile.nickname,
        sourceText: "手動入力",
      },
    ]);
  };

  const showSample = () => {
    const date1 = today();
    const next = new Date(`${date1}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const date2 = localDateKey(next);
    setSelectedFiles([]);
    setFileName("サンプル解析");
    setParsed([
      { date: date1, start: "18:00", end: "22:30", staffName: profile.nickname || "山田 花子", sourceText: `${date1} ${profile.nickname || "山田 花子"} 18:00-22:30` },
      { date: date2, start: "09:00", end: "15:00", staffName: "別のスタッフ", sourceText: `${date2} 別のスタッフ 09:00-15:00` },
    ]);
    setError("");
    setNotice("サンプルを表示しました（AI解析は行っていません）。名前が一致する行だけ登録されます。");
  };

  if (loading || (user && !roomsLoaded)) {
    return <main className="loading-screen"><span className="spinner" />読み込み中...</main>;
  }

  if (!user) {
    return (
      <main className="login-screen">
        <section className="login-card">
          <div className="brand-mark">k</div>
          <p className="eyebrow">SHIFT, MADE SIMPLE</p>
          <h1>シフトを、もっと<br />自分らしく。</h1>
          <p className="muted">予定も、代打も、給与の見込みも。<br />必要な情報をひとつの場所に。</p>
          {error && <p className="alert error">{error}</p>}
          <button className="google-button" disabled={busy} onClick={handleLogin}>
            <span className="google-g">G</span>{busy ? "ログイン中..." : "Googleでログイン"}
          </button>
          <p className="footnote">ログインするとデータがクラウドに保存されます。</p>
        </section>
      </main>
    );
  }

  return (
    <div className={`app-shell${isAdminView ? " admin-shell" : ""}`}>
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setTab("calendar"); }}>
          <span className="brand-mark small">k</span><span>kawatte</span>
        </a>
        <div className="account">
          {user.photoURL && <img className="avatar" src={user.photoURL} alt="" />}
          <span className="account-name">{profile.nickname || user.displayName || "ユーザー"}</span>
          <button className="text-button" onClick={() => void runAction(() => signOut(auth))}>ログアウト</button>
        </div>
      </header>

      <main className="content">
        <section className="welcome">
          <div>
            <p className="eyebrow">{isAdminView ? "ADMINISTRATOR" : new Intl.DateTimeFormat("ja-JP", { dateStyle: "full" }).format(new Date())}</p>
            <h1>{isAdminView ? "店舗管理" : `おかえりなさい、${profile.nickname || "ユーザー"}さん`}</h1>
            <p className="muted">{isAdminView ? "募集とシフト表の登録を管理します。" : "自分のシフト・カレンダー・応募を確認できます。"}</p>
          </div>
        </section>

        {error && <div className="alert error" role="alert">{error}<button onClick={() => setError("")}>閉じる</button></div>}
        {notice && <div className="alert success" role="status">{notice}<button onClick={() => setNotice("")}>閉じる</button></div>}

        {rooms.length === 0 ? (
          <section className="onboarding">
            <div className="onboarding-heading">
              <p className="eyebrow">GET STARTED</p>
              <h2>利用方法を選択</h2>
              <p className="muted">店舗スタッフとして参加するか、新しい店舗の管理者になります。</p>
            </div>
            <div className="onboarding-grid">
              <div className="panel">
                <p className="eyebrow">STAFF ACCESS</p><h2>スタッフとして参加</h2>
                <p className="muted">店舗管理者から共有された招待コードを入力してください。</p>
                <form className="form-stack" onSubmit={joinRoom}>
                  <label className="field"><span>招待コード</span><input value={joinCode} onChange={(event) => setJoinCode(event.target.value)} placeholder="共有されたコードを入力" required /></label>
                  <button className="primary-button" disabled={busy}>店舗に参加</button>
                </form>
              </div>
              <div className="panel">
                <p className="eyebrow">STORE ADMIN</p><h2>管理者として店舗を作成</h2>
                <p className="muted">新規ルームの作成者には、その店舗の管理者権限が付与されます。</p>
                <form className="form-stack" onSubmit={createRoom}>
                  <label className="field"><span>店舗名</span><input value={roomName} onChange={(event) => setRoomName(event.target.value)} placeholder="例：カフェ渋谷店" required /></label>
                  <button className="secondary-button" disabled={busy}>店舗を作成</button>
                </form>
              </div>
            </div>
          </section>
        ) : (
          <>
        <nav className="tabs" aria-label="メインメニュー">
          {(isAdminView
            ? [
              ["admin-requests", "募集管理"],
              ["admin-import", "シフト取込"],
              ["admin-room", "ルーム設定"],
            ] as [AppTab, string][]
            : [
              ["calendar", "マイカレンダー"],
              ["requests", "募集に応募"],
              ["settings", "プロフィール・給与"],
            ] as [AppTab, string][]
          ).map(([id, label]) => (
            <button key={id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)}>{label}</button>
          ))}
          {isAdminView
            ? <button className="tab role-switch" onClick={() => setTab("calendar")}>スタッフ画面へ</button>
            : adminRooms.length > 0 && <button className="tab role-switch" onClick={openAdminView}>管理者画面へ</button>}
        </nav>

        {tab === "calendar" && (
          <section className="dashboard-grid">
            <div className="panel calendar-panel">
              <div className="panel-heading">
                <div><p className="eyebrow">MY SCHEDULE</p><h2>マイカレンダー</h2></div>
                <div className="month-controls">
                  <button aria-label="前の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button>
                  <strong>{month.getFullYear()}年 {month.getMonth() + 1}月</strong>
                  <button aria-label="次の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button>
                </div>
              </div>
              <Calendar month={month} shifts={shifts} selectedDate={selectedDate} onSelect={setSelectedDate} />
              <div className="day-details">
                <h3>{selectedDate.replaceAll("-", "/")} のシフト</h3>
                {shifts.filter((shift) => shift.date === selectedDate).length ? (
                  shifts.filter((shift) => shift.date === selectedDate).map((shift) => (
                    <div className="day-shift" key={shift.id}>
                      <span className="shift-time">{shift.start} – {shift.end}</span>
                      <span className="tag">{shift.source === "cover" ? "代打" : "取り込み"}</span>
                    </div>
                  ))
                ) : <p className="muted small-text">この日のシフトはありません。</p>}
              </div>
            </div>
            <aside className="panel pay-panel">
              <p className="eyebrow">ESTIMATED PAY</p>
              <h2>{month.getMonth() + 1}月の見込み給料</h2>
              <strong className="pay-amount">{formatYen(monthlyPay.total)}</strong>
              <div className="pay-breakdown">
                <span>勤務時間</span><strong>{(monthlyPay.minutes / 60).toFixed(1)} 時間</strong>
                <span>深夜勤務</span><strong>{(monthlyPay.nightMinutes / 60).toFixed(1)} 時間</strong>
                <span>シフト数</span><strong>{monthlyShifts.length} 回</strong>
              </div>
              <p className="small-text muted">時給・深夜割増・交通費をもとに計算した概算です。</p>
              <button className="secondary-button full-width" onClick={() => setTab("settings")}>給与設定を確認</button>
            </aside>
          </section>
        )}

        {tab === "requests" && (
          <section className="board-layout">
            <div className="panel">
              <div className="panel-heading"><div><p className="eyebrow">STAFF REQUESTS</p><h2>募集中のシフトに応募</h2></div></div>
              <label className="field room-select">
                <span>店舗</span>
                <select value={activeRoomId} onChange={(event) => setActiveRoomId(event.target.value)}>
                  {rooms.map((room) => <option value={room.id} key={room.id}>{room.name}</option>)}
                </select>
              </label>
              {activeRoom ? (
                <div className="request-list">
                  {requests.length ? requests.map((item) => {
                    const remaining = Math.max(0, item.totalSlots - item.assignedUids.length);
                    const joined = item.assignedUids.includes(user.uid);
                    return (
                      <article className="request-card" key={item.id}>
                        <div className="request-date"><strong>{item.date.slice(5).replace("-", "/")}</strong><span>{item.start}–{item.end}</span></div>
                        <div className="request-info"><h3>{item.kind === "cover" ? "代打募集" : item.memo || "シフト募集"}</h3><p>{item.status === "open" && remaining ? `あと ${remaining} 名募集` : "募集終了"} · 申請 {item.assignedUids.length}/{item.totalSlots} 名</p></div>
                        {item.status === "open" && remaining > 0 && <button className="primary-button compact" disabled={busy || joined} onClick={() => acceptRequest(item)}>{joined ? "申請済み" : item.kind === "cover" ? "代打に応募" : "シフトに応募"}</button>}
                      </article>
                    );
                  }) : <EmptyState title="募集中のシフトはありません" detail="新しい募集があるとここに表示されます。" />}
                </div>
              ) : <EmptyState title="店舗を読み込んでいます" detail="しばらくしてから再度ご確認ください。" />}
            </div>
            <aside className="panel">
              <p className="eyebrow">JOIN ANOTHER STORE</p><h2>別の店舗に参加</h2>
              <form className="form-stack" onSubmit={joinRoom}>
                <label className="field"><span>招待コード</span><input value={joinCode} onChange={(event) => setJoinCode(event.target.value)} placeholder="共有されたコードを入力" required /></label>
                <button className="secondary-button" disabled={busy}>店舗に参加</button>
              </form>
            </aside>
          </section>
        )}

        {tab === "admin-requests" && canManageActiveRoom && (
          <section className="board-layout">
            <div className="panel">
              <div className="panel-heading"><div><p className="eyebrow">MANAGE REQUESTS</p><h2>不足枠の募集状況</h2></div></div>
              <label className="field room-select">
                <span>管理する店舗</span>
                <select value={activeRoomId} onChange={(event) => setActiveRoomId(event.target.value)}>
                  {adminRooms.map((room) => <option value={room.id} key={room.id}>{room.name}</option>)}
                </select>
              </label>
              <div className="request-list">
                {requests.length ? requests.map((item) => {
                  const remaining = Math.max(0, item.totalSlots - item.assignedUids.length);
                  return (
                    <article className="request-card" key={item.id}>
                      <div className="request-date"><strong>{item.date.slice(5).replace("-", "/")}</strong><span>{item.start}–{item.end}</span></div>
                      <div className="request-info"><h3>{item.kind === "cover" ? "代打募集" : item.memo || "シフト募集"}</h3><p>{item.status === "open" && remaining ? `あと ${remaining} 名募集` : "募集終了"} · 申請 {item.assignedUids.length}/{item.totalSlots} 名</p></div>
                      {item.status === "open" && <button className="text-button" disabled={busy} onClick={() => closeRequest(item)}>募集を終了</button>}
                    </article>
                  );
                }) : <EmptyState title="募集中のシフトはありません" detail="下のフォームから不足枠を作成できます。" />}
              </div>
            </div>
            <aside className="panel">
              <p className="eyebrow">CREATE OPENING</p><h2>不足枠を募集</h2>
              <form className="form-stack" onSubmit={createRequest}>
                <label className="field"><span>日付</span><input type="date" value={requestDate} onChange={(event) => setRequestDate(event.target.value)} required /></label>
                <div className="form-row">
                  <label className="field"><span>開始</span><input type="time" value={requestStart} onChange={(event) => setRequestStart(event.target.value)} required /></label>
                  <label className="field"><span>終了</span><input type="time" value={requestEnd} onChange={(event) => setRequestEnd(event.target.value)} required /></label>
                </div>
                <label className="field"><span>募集人数</span><input type="number" min="1" max="100" value={requestSlots} onChange={(event) => setRequestSlots(Number(event.target.value))} required /></label>
                <label className="field"><span>メモ</span><textarea rows={2} value={requestMemo} onChange={(event) => setRequestMemo(event.target.value)} placeholder="担当や補足事項" /></label>
                <button className="primary-button" disabled={busy}>不足枠を募集する</button>
              </form>
              <p className="small-text muted">募集人数に達すると自動で募集終了になります。</p>
            </aside>
          </section>
        )}

        {tab === "admin-import" && canManageActiveRoom && (
          <section className="panel import-panel">
            <p className="eyebrow">SHIFT SHEET READER</p><h2>シフト表を読み込む</h2>
            <p className="muted">画像全体やPDF、複数のスクリーンショットを切り抜かずに Gemini AI で解析します。日付・名前・勤務時間を確認、修正してから登録できます。</p>
            <label className="file-drop">
              <span className="upload-icon">↑</span><strong>{fileBusy ? "AIで解析中..." : "ファイルを選択"}</strong>
              <span className="small-text muted">PDF / PNG / JPG / WEBP · 最大20画像・ページ</span>
              <input
                type="file"
                accept="application/pdf,image/jpeg,image/png,image/webp"
                multiple
                disabled={fileBusy}
                onChange={(event) => {
                  void loadFiles(Array.from(event.target.files ?? []));
                  event.target.value = "";
                }}
              />
            </label>
            {fileProgress && <p className="small-text progress-text" role="status">{fileProgress}</p>}
            <p className="privacy-disclosure">選択した画像は解析のため Google Gemini API に送信されます。確認して登録するまでFirestoreには保存されません。</p>
            <button className="text-button sample-button" disabled={fileBusy || !selectedFiles.length} onClick={() => void loadFilesWithLocalOcr()}>選択ファイルをローカルOCRで解析（AI不使用）</button>
            <button className="text-button sample-button" disabled={fileBusy} onClick={showSample}>サンプルを表示（AI解析なし）</button>
            {fileName && <p className="small-text muted">選択中: {fileName}</p>}
            {!!parsed.length && (
              <div className="preview">
                <div className="panel-heading">
                  <div><h3>解析結果</h3><p className="small-text muted">セルを直接編集できます。不要な行は削除してください。</p></div>
                  <span className="tag">{parsed.length} 件</span>
                </div>
                <div className="table-scroll"><table><thead><tr><th>日付</th><th>スタッフ名</th><th>開始</th><th>終了</th><th>一致</th><th></th></tr></thead>
                  <tbody>{parsed.map((item, index) => {
                    const aliases = [profile.nickname, profile.displayName, user.displayName ?? ""].map(normalizeName).filter((name) => name.length >= 2);
                    const staffName = normalizeName(item.staffName);
                    const matched = staffName.length >= 2 && aliases.some((alias) => staffName.includes(alias) || alias.includes(staffName));
                    return (
                      <tr key={`${item.date}-${item.start}-${index}`}>
                        <td><input aria-label="勤務日" type="date" value={item.date} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "date", event.target.value)} /></td>
                        <td><input aria-label="スタッフ名" value={item.staffName} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "staffName", event.target.value)} /></td>
                        <td><input aria-label="開始時刻" type="time" value={item.start} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "start", event.target.value)} /></td>
                        <td><input aria-label="終了時刻" type="time" value={item.end} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "end", event.target.value)} /></td>
                        <td><span className={matched ? "match yes" : "match"}>{matched ? "あなた" : "対象外"}</span></td>
                        <td><button className="text-button" aria-label="行を削除" disabled={fileBusy} onClick={() => setParsed((rows) => rows.filter((_, rowIndex) => rowIndex !== index))}>削除</button></td>
                      </tr>
                    );
                  })}</tbody></table></div>
                <div className="preview-actions">
                  <button className="secondary-button" disabled={fileBusy} onClick={addManualShiftRow}>＋ 行を追加</button>
                  <button className="primary-button" disabled={busy || fileBusy} onClick={addParsedShifts}>一致するシフトを登録</button>
                </div>
              </div>
            )}
          </section>
        )}

        {tab === "admin-room" && canManageActiveRoom && activeRoom && (
          <section className="settings-layout">
            <div className="panel">
              <p className="eyebrow">STORE ACCESS</p><h2>招待コード・管理者</h2>
              <label className="field room-select">
                <span>管理する店舗</span>
                <select value={activeRoomId} onChange={(event) => setActiveRoomId(event.target.value)}>
                  {adminRooms.map((room) => <option value={room.id} key={room.id}>{room.name}</option>)}
                </select>
              </label>
              <div className="room-code">
                <div><strong>{activeRoom.name}</strong><span>招待コード: {activeRoom.id}</span></div>
                <button className="text-button" onClick={() => void navigator.clipboard.writeText(activeRoom.id).then(() => setNotice("招待コードをコピーしました。")).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "コピーに失敗しました。"))}>コードをコピー</button>
              </div>
              {activeRoom.ownerUid === user.uid && (
                <section className="room-admins">
                  <div className="panel-heading"><div><p className="eyebrow">ROOM ADMINS</p><h3>管理者を指定</h3></div></div>
                  <p className="small-text muted">ルーム作成者のみが、参加済みメンバーを管理者に指定できます。</p>
                  <div className="member-list">
                    {activeRoom.memberUids.map((memberUid) => {
                      const memberIsAdmin = activeRoom.adminUids?.includes(memberUid) ?? false;
                      return (
                        <div className="member-row" key={memberUid}>
                          <code>{memberUid}</code>
                          {memberUid === activeRoom.ownerUid
                            ? <span className="tag">作成者</span>
                            : <button className="text-button" disabled={busy} onClick={() => setRoomAdmin(memberUid, !memberIsAdmin)}>
                              {memberIsAdmin ? "管理者を解除" : "管理者に指定"}
                            </button>}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
            <aside className="panel">
              <p className="eyebrow">NEW STORE</p><h2>別の店舗を作成</h2>
              <form className="form-stack" onSubmit={createRoom}>
                <label className="field"><span>店舗名</span><input value={roomName} onChange={(event) => setRoomName(event.target.value)} placeholder="例：カフェ渋谷店" required /></label>
                <button className="secondary-button" disabled={busy}>管理者として作成</button>
              </form>
            </aside>
          </section>
        )}

        {tab === "settings" && (
          <section className="settings-layout single-column">
            <div className="panel">
              <p className="eyebrow">PROFILE & PAY</p><h2>プロフィール・給与設定</h2>
              <form className="form-stack" onSubmit={saveProfile}>
                <label className="field"><span>ニックネーム</span><input value={profile.nickname} onChange={(event) => setProfile({ ...profile, nickname: event.target.value })} required maxLength={40} /></label>
                <label className="field"><span>Google アカウント表示名</span><input value={profile.displayName} readOnly /></label>
                <label className="field"><span>時給（円）</span><input type="number" min="0" value={profile.hourlyWage} onChange={(event) => setProfile({ ...profile, hourlyWage: Number(event.target.value) })} required /></label>
                <label className="check-field"><input type="checkbox" checked={profile.nightPremium} onChange={(event) => setProfile({ ...profile, nightPremium: event.target.checked })} /><span>22:00〜5:00 の勤務に深夜25%割増を適用</span></label>
                <label className="field"><span>交通費（1シフトあたり・円）</span><input type="number" min="0" value={profile.transportPerShift} onChange={(event) => setProfile({ ...profile, transportPerShift: Number(event.target.value) })} required /></label>
                <button className="primary-button" disabled={busy}>設定を保存</button>
              </form>
              <div className="privacy-note"><strong>データの保存先</strong><p className="small-text muted">プロフィールと自分のシフトは Firestore に保存され、ログイン中はリアルタイムで同期されます。</p></div>
            </div>
          </section>
        )}
          </>
        )}
      </main>
      <footer>kawatte <span>シフトを、もっと自分らしく。</span></footer>
    </div>
  );
}

function Calendar({
  month,
  shifts,
  selectedDate,
  onSelect,
}: {
  month: Date;
  shifts: Shift[];
  selectedDate: string;
  onSelect: (date: string) => void;
}) {
  const firstDay = new Date(month.getFullYear(), month.getMonth(), 1);
  const startOffset = (firstDay.getDay() + 6) % 7;
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = [...Array(startOffset).fill(null), ...Array.from({ length: days }, (_, index) => index + 1)];
  while (cells.length % 7) cells.push(null);
  const counts = shifts.reduce<Record<string, number>>((result, shift) => {
    result[shift.date] = (result[shift.date] ?? 0) + 1;
    return result;
  }, {});
  return (
    <div className="calendar">
      <div className="weekdays">{["月", "火", "水", "木", "金", "土", "日"].map((day) => <span key={day}>{day}</span>)}</div>
      <div className="calendar-days">
        {cells.map((day, index) => {
          if (!day) return <span className="calendar-empty" key={`empty-${index}`} />;
          const date = `${monthKey(month)}-${String(day).padStart(2, "0")}`;
          return (
            <button key={date} className={`calendar-day${date === selectedDate ? " selected" : ""}${counts[date] ? " has-shift" : ""}`} onClick={() => onSelect(date)}>
              <span>{day}</span>{counts[date] && <i>{counts[date]}件</i>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return <div className="empty-state"><span className="empty-icon">✳</span><strong>{title}</strong><p>{detail}</p></div>;
}

export default App;
