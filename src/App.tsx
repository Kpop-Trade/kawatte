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
  deleteDoc,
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
import { auth, authPersistenceReady, db, googleProvider } from "./firebase";
import { isRoomAdmin } from "./roomAccess";
import { cleanStaffId, idsAlmostMatch, matchRegisteredPerson, type RegisteredMember } from "./personMatch";
import type { ParsedShift } from "./shiftParser";

type AppTab = "calendar" | "requests" | "settings" | "admin-requests" | "admin-import" | "admin-room";

interface Profile {
  nickname: string;
  displayName: string;
  staffId: string;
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

interface StaffMember extends RegisteredMember {
  id: string;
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
  staffId: "",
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

const localDateKey = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
const today = () => localDateKey(new Date());
const formatYen = (amount: number) =>
  new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 }).format(
    Math.round(amount),
  );
const isValidShiftRow = (shift: ParsedShift) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shift.date)) return false;
  const date = new Date(`${shift.date}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== shift.date) return false;
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.start)
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(shift.end)
    && Boolean(shift.staffName.trim());
};

function rowMatch(item: ParsedShift, members: RegisteredMember[]) {
  return matchRegisteredPerson(
    { staffId: item.staffId, staffName: item.readName ?? item.staffName },
    members,
  );
}

function shownStaffName(item: ParsedShift, members: RegisteredMember[]) {
  const decision = rowMatch(item, members);
  if (item.nameEdited || !decision.member) return item.staffName;
  return decision.officialName;
}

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
  const [staffMembers, setStaffMembers] = useState<StaffMember[]>([]);
  const [memberIdDraft, setMemberIdDraft] = useState("");
  const [memberNameDraft, setMemberNameDraft] = useState("");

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
            staffId: saved.staffId ?? emptyProfile.staffId,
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
    if (!activeRoomId || !user) {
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
  }, [activeRoomId, user]);

  useEffect(() => {
    if (rooms.length && !rooms.some((room) => room.id === activeRoomId)) {
      setActiveRoomId(rooms[0]!.id);
    }
  }, [rooms, activeRoomId]);

  const activeRoom = rooms.find((room) => room.id === activeRoomId);
  const canManageActiveRoom = isRoomAdmin(activeRoom, user?.uid);
  const registeredMembers = useMemo(() => {
    const list = staffMembers.filter((member) => member.staffId && member.name);
    const ownId = cleanStaffId(profile.staffId);
    if (ownId && profile.nickname.trim() && !list.some((member) => cleanStaffId(member.staffId) === ownId)) {
      list.push({ id: "profile", staffId: ownId, name: profile.nickname.trim() });
    }
    return list;
  }, [staffMembers, profile.staffId, profile.nickname]);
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

  useEffect(() => {
    if (!activeRoomId || !canManageActiveRoom) {
      setStaffMembers([]);
      return;
    }
    return onSnapshot(
      query(collection(db, "kawatte_members"), where("roomId", "==", activeRoomId)),
      (snapshot) => setStaffMembers(snapshot.docs.map((entry) => {
        const data = entry.data();
        return {
          id: entry.id,
          staffId: typeof data.staffId === "string" ? data.staffId : "",
          name: typeof data.name === "string" ? data.name : "",
        };
      })),
      (reason) => setError(`メンバー同期エラー: ${reason.message}`),
    );
  }, [activeRoomId, canManageActiveRoom]);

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
        staffId: profile.staffId.trim().toUpperCase(),
        hourlyWage: Math.max(0, Number(profile.hourlyWage) || 0),
        nightPremium: profile.nightPremium,
        transportPerShift: Math.max(0, Number(profile.transportPerShift) || 0),
        updatedAt: serverTimestamp(),
      }, { merge: true });
    }, "設定を保存しました。");
  };

  const saveStaffMember = (event: FormEvent) => {
    event.preventDefault();
    if (!user || !activeRoom || !canManageActiveRoom) return;
    const staffId = cleanStaffId(memberIdDraft);
    const name = memberNameDraft.trim();
    if (staffId.length < 4) {
      setError("スタッフIDは4文字以上にしてください。");
      return;
    }
    if (!name || name.length > 40) {
      setError("メンバー名を40文字以内で入力してください。");
      return;
    }
    void runAction(async () => {
      await setDoc(doc(db, "kawatte_members", `${activeRoom.id}_${staffId}`), {
        roomId: activeRoom.id,
        staffId,
        name,
        updatedAt: serverTimestamp(),
      });
      setMemberIdDraft("");
      setMemberNameDraft("");
    }, "メンバーを登録しました。");
  };

  const removeStaffMember = (memberId: string) => {
    if (!canManageActiveRoom) return;
    void runAction(async () => {
      await deleteDoc(doc(db, "kawatte_members", memberId));
    }, "メンバーを削除しました。");
  };

  const addParsedShifts = () => {
    if (!user || !canManageActiveRoom) {
      setError("シフトの登録はルーム作成者か指定された管理者のみ行えます。");
      return;
    }
    const matches = parsed.flatMap((item) => {
      const decision = rowMatch(item, registeredMembers);
      if (!decision.ok || !decision.member) return [];
      if (!idsAlmostMatch(decision.member.staffId, profile.staffId)) return [];
      const staffName = shownStaffName(item, registeredMembers).trim();
      return [{ ...item, staffName }];
    });
    if (!matches.length) {
      setError("あなたのスタッフIDでOKになった行がありません。IDがほぼ一致し、読み取った名前が登録名と2文字以上そろっている必要があります。");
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
    setFileName(selectedFiles.map((file) => file.name).join("、"));
    setFileBusy(true);
    setFileProgress("この端末で読み取っています...");
    setError("");
    setNotice("");
    setParsed([]);
    try {
      const { readShiftFile } = await import("./shiftParser");
      const extracted: ParsedShift[] = [];
      for (const [index, file] of selectedFiles.entries()) {
        setFileProgress(`読み取り中 (${index + 1}/${selectedFiles.length}): ${file.name}`);
        const read = await readShiftFile(file, (message) => {
          setFileProgress(`${message} (${index + 1}/${selectedFiles.length})`);
        });
        extracted.push(...read.shifts.map((row) => ({
          ...row,
          sourceText: row.sourceText || file.name,
          readName: row.readName ?? row.staffName,
          nameEdited: false,
        })));
        setParsed([...extracted]);
      }
      const fromSchedule = extracted.some((row) => row.nameImage);
      setNotice(extracted.length
        ? fromSchedule
          ? `${extracted.length}人分を読み取りました。IDが登録メンバーとほぼ同じ行は、登録してある名前を表示します。読み取った名前と2文字以上そろっていればOKです。`
          : `${extracted.length}件を読み取りました。確認・修正してから登録してください。`
        : "この画像からシフトを読み取れませんでした。表全体が写っている画像でもう一度お試しください。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "ファイルを読み取れませんでした。");
    } finally {
      setFileBusy(false);
      setFileProgress("");
    }
  };

  const updateParsedShift = (index: number, field: keyof ParsedShift, value: string) => {
    setParsed((rows) => rows.map((row, rowIndex) => {
      if (rowIndex !== index) return row;
      if (field === "staffName") return { ...row, staffName: value, nameEdited: true };
      if (field === "staffId") return { ...row, staffId: value, nameEdited: false };
      return { ...row, [field]: value };
    }));
  };

  const addManualShiftRow = () => {
    setParsed((rows) => [
      ...rows,
      {
        date: today(),
        start: "09:00",
        end: "17:00",
        staffName: profile.nickname,
        readName: profile.nickname,
        sourceText: "手動入力",
      },
    ]);
  };

  const showSample = () => {
    const date1 = today();
    const next = new Date(`${date1}T00:00:00`);
    next.setDate(next.getDate() + 1);
    const date2 = localDateKey(next);
    setFileName("サンプル解析");
    setParsed([
      { date: date1, start: "18:00", end: "22:30", staffName: profile.nickname || "山田 花子", sourceText: `${date1} ${profile.nickname || "山田 花子"} 18:00-22:30` },
      { date: date2, start: "09:00", end: "15:00", staffName: "別のスタッフ", sourceText: `${date2} 別のスタッフ 09:00-15:00` },
    ]);
    setError("");
    setNotice("サンプルを表示しました。IDがほぼ一致し、名前が2文字以上そろった行だけ登録されます。");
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
            <p className="muted">この端末の中だけでシフト表を読み取ります。画像やPDFは外部に送りません。読み取ったIDが登録メンバーと1文字以内で一致したら、そのIDに紐づいた名前を表示します。読み取った名前と2文字以上そろっていればOKです。</p>
            <form className="member-register" onSubmit={saveStaffMember}>
              <div className="panel-heading">
                <div><p className="eyebrow">MEMBER IDS</p><h3>メンバーのIDと名前</h3></div>
              </div>
              <p className="small-text muted">シフト表を読む前に、スタッフIDと正確な名前を登録してください。同じIDを入れると名前を上書きします。</p>
              <div className="form-row">
                <label className="field"><span>スタッフID</span><input value={memberIdDraft} onChange={(event) => setMemberIdDraft(event.target.value.toUpperCase())} placeholder="QA6331" maxLength={16} autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label>
                <label className="field"><span>名前</span><input value={memberNameDraft} onChange={(event) => setMemberNameDraft(event.target.value)} placeholder="山田花子" maxLength={40} /></label>
              </div>
              <button className="secondary-button" disabled={busy} type="submit">メンバーを登録</button>
              {!!staffMembers.length && (
                <div className="member-list">
                  {staffMembers.map((member) => (
                    <div className="member-row" key={member.id}>
                      <span><code>{member.staffId}</code> {member.name}</span>
                      <button className="text-button" type="button" disabled={busy} onClick={() => removeStaffMember(member.id)}>削除</button>
                    </div>
                  ))}
                </div>
              )}
            </form>
            <label className="file-drop">
              <span className="upload-icon">↑</span><strong>{fileBusy ? "読み取り中..." : "ファイルを選択"}</strong>
              <span className="small-text muted">PDF / PNG / JPG / WEBP</span>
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
            <button className="text-button sample-button" disabled={fileBusy} onClick={showSample}>サンプルを表示</button>
            {fileName && <p className="small-text muted">選択中: {fileName}</p>}
            {!!parsed.length && parsed.some((row) => row.nameImage) && (
              <label className="field sheet-date">
                <span>この表の日付</span>
                <input
                  aria-label="この表の日付"
                  type="date"
                  value={parsed[0]?.date ?? ""}
                  disabled={fileBusy}
                  onChange={(event) => {
                    const date = event.target.value;
                    setParsed((rows) => rows.map((row) => ({ ...row, date })));
                  }}
                />
              </label>
            )}
            {!!parsed.length && (
              <div className="preview">
                <div className="panel-heading">
                  <div><h3>解析結果</h3><p className="small-text muted">セルを直接編集できます。不要な行は削除してください。</p></div>
                  <span className="tag">{parsed.length} 件</span>
                </div>
                <div className="table-scroll"><table><thead><tr><th>日付</th><th>ID</th><th>スタッフ名</th><th>開始</th><th>終了</th><th>一致</th><th></th></tr></thead>
                  <tbody>{parsed.map((item, index) => {
                    const decision = rowMatch(item, registeredMembers);
                    const nameValue = shownStaffName(item, registeredMembers);
                    const readName = item.readName ?? "";
                    const status = decision.ok ? "OK" : decision.member ? "要確認" : "対象外";
                    return (
                      <tr key={`${item.start}-${item.end}-${index}`}>
                        <td><input aria-label="勤務日" type="date" value={item.date} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "date", event.target.value)} /></td>
                        <td><input className="id-input" aria-label="スタッフID" value={item.staffId ?? ""} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "staffId", event.target.value)} /></td>
                        <td>
                          <div className="name-cell">
                            {item.nameImage && <img className="name-thumb" src={item.nameImage} alt="名前の画像" />}
                            <div>
                              <input aria-label="スタッフ名" placeholder={item.nameImage ? "名前" : ""} value={nameValue} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "staffName", event.target.value)} />
                              {decision.member && readName && readName !== nameValue && <span className="read-name">読み取り: {readName}</span>}
                            </div>
                          </div>
                        </td>
                        <td><input aria-label="開始時刻" type="time" value={item.start} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "start", event.target.value)} /></td>
                        <td><input aria-label="終了時刻" type="time" value={item.end} disabled={fileBusy} onChange={(event) => updateParsedShift(index, "end", event.target.value)} /></td>
                        <td><span className={decision.ok ? "match yes" : decision.member ? "match warn" : "match"}>{status}</span></td>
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
                <label className="field"><span>スタッフID</span><input value={profile.staffId} onChange={(event) => setProfile({ ...profile, staffId: event.target.value.toUpperCase() })} placeholder="シフト表のID" maxLength={16} autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label>
                <p className="small-text muted">シフト表のIDが、ここに入れたスタッフIDとほぼ同じで、読み取った名前がニックネームと2文字以上そろった行を、あなたとして登録します。他の人の名前は、シフト取込のメンバー登録にIDとセットで入れておきます。</p>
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
