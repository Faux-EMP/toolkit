console.log("=== TOOLKIT WORKER LOADED ===");
spindle.log.info("Toolkit worker started!");

let cachedUserId = null;
let cachedChatId = null;
let cachedConnectionId = null;

const chatVaultModes = new Map();
const DEFAULT_VAULT_MODE = "all";
const memoryFoldersCache = new Map();

const KNOWN_CHARACTER_IDS = {
  "f9c982eb-73ff-4b87-bba8-56a4e57ad3c1": "Assistant",
  "99869eb2-3ee5-4e4e-a662-881bbf0e907f": "En"
};

function normalizeCharAlias(name) {
  const raw = String(name || "Assistant").toLowerCase().trim();
  if (raw === "en" || raw === "entropy simulation cycle") return "en";
  if (raw === "jun" || raw === "junior assistant") return "jun";
  if (raw === "blanc" || raw === "blank slate") return "blanc";
  return raw;
}

function resolveUserId(arg) {
  if (typeof arg === "string" && arg.trim()) return arg.trim();
  if (arg && typeof arg === "object") {
    const candidate = arg.userId || arg.user_id || arg.uid || arg.user?.id;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return cachedUserId;
}

function resolveChatId(arg) {
  if (typeof arg === "string" && arg.trim()) return arg.trim();
  if (arg && typeof arg === "object") {
    const candidate = arg.chatId || arg.chat_id || arg.id;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return cachedChatId;
}

function rememberUserId(uid) {
  if (!uid || typeof uid !== "string" || !uid.trim()) return;
  cachedUserId = uid.trim();
  if (spindle.variables?.global?.set) {
    Promise.resolve(spindle.variables.global.set("toolkit_cached_uid", cachedUserId)).catch(() => { });
  }
}

async function ensureUserId(candidate) {
  const direct = resolveUserId(candidate);
  if (direct) {
    rememberUserId(direct);
    return direct;
  }
  if (cachedUserId) return cachedUserId;
  if (spindle.variables?.global?.get) {
    try {
      const raw = await spindle.variables.global.get("toolkit_cached_uid");
      const val = (raw && typeof raw === "object") ? (raw.value ?? raw.data) : raw;
      if (typeof val === "string" && val.trim()) {
        cachedUserId = val.trim();
        return cachedUserId;
      }
    } catch (e) { }
  }
  return cachedUserId;
}

ensureUserId().catch(() => { });

for (const evt of ["MESSAGE_SENT", "CHAT_SWITCHED", "CHAT_CHANGED", "GENERATION_STARTED"]) {
  spindle.on(evt, (payload, uid) => {
    const resolvedUid = resolveUserId(uid) || resolveUserId(payload);
    if (resolvedUid) rememberUserId(resolvedUid);

    const resolvedCid = resolveChatId(payload);
    if (resolvedCid) cachedChatId = resolvedCid;

    const connId = payload?.connectionId || payload?.connection_id;
    if (connId) cachedConnectionId = connId;
  });
}

async function getActiveChatId(chatId, userId) {
  const direct = resolveChatId(chatId);
  if (direct) return direct;
  const uId = await ensureUserId(userId);
  if (spindle.chats?.getActive) {
    try {
      const active = await spindle.chats.getActive(uId);
      if (active?.id) {
        cachedChatId = active.id;
        return active.id;
      }
    } catch (e) { }
  }
  return cachedChatId;
}

async function getActiveCharacterInfo(chatId, userId, payload = null) {
  let charName = "Assistant";
  let charId = null;
  let resolved = false;

  try {
    // 1. Check the latest non-user message first (includes the in-flight empty stub for the current turn!)
    if (chatId && spindle.chat?.getMessages) {
      const rawMsgs = await spindle.chat.getMessages(chatId, userId);
      const msgs = Array.isArray(rawMsgs) ? rawMsgs : (rawMsgs?.messages || rawMsgs?.data || []);
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || m.is_user || m.role === "user" || m.role === "system") continue;
        const msgCharId = m.extra?.character_id || m.character_id || m.characterId;
        const msgCharName = m.extra?.character_name || m.extra?.characterName || m.character_name || m.characterName;
        if (msgCharName) {
          charName = msgCharName;
          resolved = true;
        }
        if (msgCharId) {
          charId = msgCharId;
          break;
        }
      }
    }

    // 2. Fall back to the chat's primary character_id if no assistant message stub had one
    if (!charId) {
      const chatObj = chatId ? await spindle.chats?.get?.(chatId, userId) : null;
      const active = await spindle.chats?.getActive?.(userId);
      const src = chatObj || active;
      if (src) {
        charId = src.character_id || src.characterId || src.character?.id || null;
      }
    }

    // 3. Resolve charId via known UUID map first
    if (charId && KNOWN_CHARACTER_IDS[charId]) {
      charName = KNOWN_CHARACTER_IDS[charId];
      resolved = true;
    }

    // 4. Resolve charId -> character name via spindle.characters if available
    if (charId && !resolved && spindle.characters?.get) {
      const charObj = await spindle.characters.get(charId, userId);
      const foundName = charObj?.name || charObj?.character?.name || charObj?.data?.name;
      if (foundName) {
        charName = foundName;
        resolved = true;
      }
    }

    if (charId && !resolved && spindle.characters?.list) {
      const listRaw = await spindle.characters.list(userId);
      const list = Array.isArray(listRaw) ? listRaw : (listRaw?.characters || listRaw?.data || []);
      const match = list.find(c => (c?.id || c?.character_id) === charId);
      const foundName = match?.name || match?.character?.name || match?.data?.name;
      if (foundName) {
        charName = foundName;
        resolved = true;
      }
    }

    // 5. Backup: check toolPayload context if available
    if (!resolved && payload) {
      const ctxText = payload?.args?.context || payload?.context || "";
      const match = ctxText.match(/Character being portrayed:\s*<([^>\n]+)>/i)
        || ctxText.match(/^Write\s+(.+?)'s\s+next\s+reply/i);
      if (match?.[1]) {
        charName = match[1].trim();
        resolved = true;
      }
    }
  } catch (err) {
    spindle.log?.warn?.(`[Interlinked] getActiveCharacterInfo error: ${err?.message || err}`);
  }

  return { name: charName, id: charId, charName, charId };
}

async function getVaultMode(chatId, userId) {
  const uId = await ensureUserId(userId);
  const cId = await getActiveChatId(chatId, uId);
  if (cId && chatVaultModes.has(cId)) {
    return chatVaultModes.get(cId);
  }
  if (cId && spindle.variables?.chat?.get) {
    try {
      const raw = await spindle.variables.chat.get(cId, "vault_mode", uId);
      const val = (raw && typeof raw === "object") ? (raw.value ?? raw.data) : raw;
      if (val === "all" || val === "strict") {
        chatVaultModes.set(cId, val);
        return val;
      }
    } catch (e) { }
  }
  return DEFAULT_VAULT_MODE;
}

async function setVaultMode(chatId, userId, targetMode) {
  const uId = await ensureUserId(userId);
  const cId = await getActiveChatId(chatId, uId);
  const current = await getVaultMode(cId, uId);

  const nextMode = (targetMode === "all" || targetMode === "strict")
    ? targetMode
    : (current === "all" ? "strict" : "all");

  if (cId) {
    chatVaultModes.set(cId, nextMode);
    if (spindle.variables?.chat?.set) {
      try {
        await spindle.variables.chat.set(cId, "vault_mode", nextMode, uId);
      } catch (e) {
        console.warn("variables.chat.set warning:", e.message);
      }
    }
  }

  const label = nextMode === "all"
    ? "All Vaults Mode (Searching ALL Vaults in this chat)"
    : "Strict Mode (Searching ONLY attached Vaults in this chat)";

  if (spindle.toast?.info) {
    try { spindle.toast.info(`Toolkit: ${label}`); } catch (e) { }
  } else if (typeof spindle.toast === "function") {
    try { spindle.toast(`Toolkit: ${label}`); } catch (e) { }
  }

  console.log(`=== VAULT MODE CHANGED (Chat: ${cId || "active"}) -> ${nextMode} ===`);
  return { mode: nextMode, label };
}

// === ARCHIVES SYSTEM (Shared 'Archives' + Personal '<Character>'s Archive') ===
function decodeDocBytes(raw) {
  if (!raw) return null;
  if (typeof raw === "string") return raw;
  try {
    if (raw instanceof Uint8Array || (typeof Buffer !== "undefined" && Buffer.isBuffer(raw))) {
      return new TextDecoder().decode(raw);
    }
    if (Array.isArray(raw)) {
      return new TextDecoder().decode(new Uint8Array(raw));
    }
    if (typeof raw === "object" && Array.isArray(raw.data)) {
      return new TextDecoder().decode(new Uint8Array(raw.data));
    }
    if (typeof raw === "object" && raw.buffer instanceof ArrayBuffer) {
      return new TextDecoder().decode(new Uint8Array(raw.buffer));
    }
  } catch (e) { }
  return null;
}

async function readDatabankDocText(docApi, bankId, docItem, uId) {
  const direct = decodeDocBytes(docItem?.content ?? docItem?.text ?? docItem?.body ?? docItem?.markdown ?? docItem?.data);
  if (direct) return direct;

  const docId = docItem?.id || docItem?.documentId || docItem?.doc_id;
  if (!docId) return null;

  for (const fnName of ["get", "read", "getContent", "readBinary"]) {
    if (typeof docApi?.[fnName] !== "function") continue;
    let res = null;
    try {
      res = await docApi[fnName](docId, uId);
    } catch (e1) {
      try {
        res = await docApi[fnName](bankId, docId, uId);
      } catch (e2) {
        try {
          res = await docApi[fnName](docId, { userId: uId }, uId);
        } catch (e3) { }
      }
    }
    if (res) {
      const unwrapped = res?.document || res?.data || res;
      const decoded = decodeDocBytes(unwrapped?.content ?? unwrapped?.text ?? unwrapped?.body ?? unwrapped?.markdown ?? unwrapped?.data ?? res);
      if (decoded) return decoded;
    }
  }
  return null;
}

function cleanFactLine(line) {
  return String(line || "")
    .trim()
    .replace(/^(?:\d+[\.\)]\s*)+/, "")
    .replace(/^[-*•]\s+/, "")
    .trim();
}

function parseFolderMarkdown(mdText, fallbackName = "") {
  if (!mdText || typeof mdText !== "string") return null;
  const dedupedText = stripChunkOverlaps(mdText);
  const lines = dedupedText.split(/\r?\n/);
  let name = fallbackName;
  let type = null;
  let description = null;
  const facts = [];
  let inFacts = false;

  const normText = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!inFacts) {
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1) {
        name = h1[1].trim();
        continue;
      }
      const catMatch = line.match(/^\*\*Category:\*\*\s*(.+)$/i);
      if (catMatch) {
        type = catMatch[1].trim();
        continue;
      }
      const descMatch = line.match(/^\*\*Description:\*\*\s*(.+)$/i);
      if (descMatch) {
        description = descMatch[1].trim();
        continue;
      }
      if (/^##\s*Compiled\s+Facts/i.test(line)) {
        inFacts = true;
        continue;
      }
      if (/^\*\*(Access|Last\s+Updated):\*\*/i.test(line)) {
        continue;
      }
    } else {
      if (/^#+\s/.test(line) || /^\*\*(Category|Access|Description|Last\s+Updated):\*\*/i.test(line)) continue;
      const hasListMarker = /^(?:\d+[\.\)]|[-*•])\s+/.test(line);
      const cleaned = cleanFactLine(line);
      if (!cleaned) continue;

      const norm = normText(cleaned);
      if (!norm) continue;

      // 1. Exact duplicate anywhere in the dossier
      if (facts.some(f => normText(f) === norm)) {
        continue;
      }

      let handled = false;
      const scanStart = Math.max(0, facts.length - 10);

      // 2. Catch chunk-seam fragments, truncated prefixes, and overlapping splits
      for (let j = facts.length - 1; j >= scanStart; j--) {
        const prev = facts[j];
        const prevNorm = normText(prev);

        // Clipped suffix/fragment from the start of the next chunk
        if (
          (!hasListMarker && norm.length >= 4 && (prevNorm.endsWith(norm) || (norm.length >= 16 && prevNorm.includes(norm)))) ||
          (hasListMarker && norm.length >= 20 && prevNorm.includes(norm))
        ) {
          handled = true;
          break;
        }

        // Previous fact was cut off at chunk end and this line is the complete version
        if (prevNorm.length >= 15 && cleaned.length > prev.length && (norm.startsWith(prevNorm) || (prevNorm.length >= 25 && norm.includes(prevNorm)))) {
          facts[j] = cleaned;
          handled = true;
          break;
        }

        // Split across seam with overlap: suffix of prev matches prefix of unnumbered continuation
        if (!hasListMarker && cleaned.length >= 15 && prev.length >= 15) {
          const maxOverlap = Math.min(prev.length, cleaned.length);
          let overlapLen = 0;
          for (let k = maxOverlap; k >= 15; k--) {
            if (prev.slice(-k).toLowerCase() === cleaned.slice(0, k).toLowerCase()) {
              overlapLen = k;
              break;
            }
          }
          if (overlapLen >= 15) {
            facts[j] = prev + cleaned.slice(overlapLen);
            handled = true;
            break;
          }
        }
      }

      if (!handled) {
        facts.push(cleaned);
      }
    }
  }

  return { name, type, description, facts, foundFactsHeader: inFacts };
}

function makeFolderKey(folderName, scope = "shared", owner = null) {
  const cleanName = String(folderName || "").toLowerCase().trim();
  const s = String(scope || "shared").toLowerCase().trim();
  if (s === "private" || s === "character" || s === "personal") {
    const ownerNorm = normalizeCharAlias(owner || "Assistant");
    return `private:${ownerNorm}:${cleanName}`;
  }
  return `shared:${cleanName}`;
}

async function pullEditsFromDatabanks(allFolders, uId) {
  if (!spindle.databanks?.list || !spindle.databanks?.documents?.list) return allFolders;
  let changed = false;

  try {
    let rawBanks = null;
    try {
      rawBanks = await spindle.databanks.list({ userId: uId }, uId);
    } catch (e1) {
      rawBanks = await spindle.databanks.list(uId);
    }
    const banks = Array.isArray(rawBanks) ? rawBanks : (rawBanks?.databanks || rawBanks?.data || []);
    if (banks.length === 0) return allFolders;

    const archiveBanks = banks.filter(b => {
      const n = String(b?.name || "").toLowerCase().trim();
      return n === "archives" || n.endsWith("'s archive");
    });

    const docApi = spindle.databanks.documents;
    const scannedBankPrefixes = new Set();
    const seenKeysInBanks = new Set();

    for (const bank of archiveBanks) {
      const bankId = bank?.id || bank?.databankId;
      if (!bankId) continue;

      const bankNameLower = String(bank?.name || "").toLowerCase().trim();
      const isPrivateBank = bankNameLower.endsWith("'s archive");
      const bankOwner = isPrivateBank ? bankNameLower.replace(/'s archive$/i, "").trim() : null;
      const bankPrefix = isPrivateBank ? `private:${normalizeCharAlias(bankOwner)}:` : "shared:";

      let rawDocs = null;
      try {
        try {
          rawDocs = await docApi.list(bankId, { limit: 100, userId: uId }, uId);
        } catch (e2) {
          rawDocs = await docApi.list(bankId, uId);
        }
      } catch (listErr) {
        console.warn(`Databank list warning (${bank.name}):`, listErr.message);
        continue;
      }
      if (rawDocs === null || rawDocs === undefined) continue;

      scannedBankPrefixes.add(bankPrefix);
      const docs = Array.isArray(rawDocs) ? rawDocs : (rawDocs?.data || rawDocs?.documents || []);

      for (const d of docs) {
        const rawTitle = String(d.filename || d.name || d.title || "").trim();
        if (!rawTitle) continue;

        const folderNameFromDoc = rawTitle.replace(/^\[.*?\]\s*/, "").replace(/\.md$/i, "").trim();
        if (!folderNameFromDoc) continue;

        const key = makeFolderKey(folderNameFromDoc, isPrivateBank ? "private" : "shared", bankOwner);
        seenKeysInBanks.add(key);

        const mdText = await readDatabankDocText(docApi, bankId, d, uId);
        if (!mdText) continue;

        const parsed = parseFolderMarkdown(mdText, folderNameFromDoc);
        if (!parsed || (!parsed.foundFactsHeader && parsed.facts.length === 0)) continue;

        const existing = allFolders[key];
        if (existing) {
          const oldFactsJson = JSON.stringify((existing.facts || []).map(cleanFactLine));
          const newFactsJson = JSON.stringify(parsed.facts);
          const descChanged = parsed.description && parsed.description !== existing.description;
          const typeChanged = parsed.type && parsed.type !== existing.type;

          if (oldFactsJson !== newFactsJson || descChanged || typeChanged) {
            existing.facts = parsed.facts;
            if (parsed.description) existing.description = parsed.description;
            if (parsed.type) existing.type = parsed.type;
            memoryFoldersCache.set(key, existing);
            allFolders[key] = existing;
            changed = true;
            console.log(`=== PULLED MANUAL DATABANK EDITS FOR: ${existing.name} (${parsed.facts.length} facts) ===`);
          }
        }
      }
    }

    // Prune dossiers that were manually deleted in the Databank UI (only for successfully listed banks)
    for (const [k, folder] of Object.entries(allFolders)) {
      if (!folder) continue;
      const customBank = String(folder.databank || "").toLowerCase().trim();
      if (customBank && customBank !== "archives" && !customBank.endsWith("'s archive")) continue;

      const expectedPrefix = (folder.scope === "private" || folder.scope === "character")
        ? `private:${normalizeCharAlias(folder.owner || "Assistant")}:`
        : "shared:";

      if (scannedBankPrefixes.has(expectedPrefix) && !seenKeysInBanks.has(k)) {
        delete allFolders[k];
        memoryFoldersCache.delete(k);
        changed = true;
        console.log(`=== PRUNED DELETED DATABANK FOLDER: ${folder.name} (${k}) ===`);
      }
    }

    if (changed && spindle.variables?.global?.set) {
      await spindle.variables.global.set("toolkit_folders", JSON.stringify(allFolders), uId);
    }
  } catch (err) {
    console.warn("Databank pull sync warning:", err.message);
  }

  return allFolders;
}

async function getGlobalFolders(userId, syncFromBanks = true) {
  const uId = await ensureUserId(userId);
  let migrated = false;
  if (spindle.variables?.global?.get) {
    try {
      const raw = await spindle.variables.global.get("toolkit_folders", uId);
      const unwrapped = (raw && typeof raw === "object" && ("value" in raw || "data" in raw))
        ? (raw.value ?? raw.data)
        : raw;
      const parsed = typeof unwrapped === "string" ? JSON.parse(unwrapped) : unwrapped;
      if (parsed && typeof parsed === "object") {
        memoryFoldersCache.clear();
        for (const [k, v] of Object.entries(parsed)) {
          if (!v || typeof v !== "object") continue;
          if (Array.isArray(v.facts)) {
            v.facts = v.facts.map(cleanFactLine).filter(Boolean);
          }
          const canonicalKey = makeFolderKey(v.name || k, v.scope, v.owner);
          if (canonicalKey !== k) migrated = true;
          memoryFoldersCache.set(canonicalKey, v);
        }
      }
    } catch (e) { }
  }
  const allFolders = Object.fromEntries(memoryFoldersCache.entries());
  if (migrated && spindle.variables?.global?.set) {
    try {
      await spindle.variables.global.set("toolkit_folders", JSON.stringify(allFolders), uId);
    } catch (e) { }
  }
  if (syncFromBanks) {
    return await pullEditsFromDatabanks(allFolders, uId);
  }
  return allFolders;
}

function canCharacterAccessFolder(folder, activeCharName, activeCharId = null) {
  if (!folder) return false;
  const scope = String(folder.scope || "shared").toLowerCase();
  if (scope !== "private" && scope !== "character") return true;
  if (folder.ownerId && activeCharId) {
    return folder.ownerId === activeCharId;
  }
  const owner = normalizeCharAlias(folder.owner || "Assistant");
  const current = normalizeCharAlias(activeCharName || "Assistant");
  return owner === current;
}

function formatCategoryTag(typeStr) {
  const raw = String(typeStr || "Topic").trim();
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

function buildFolderMarkdown(folder) {
  const scopeLabel = (folder.scope === "private" || folder.scope === "character")
    ? `Private (${folder.owner || "Assistant"} Only)`
    : "Shared (Global Archives)";
  const lines = [
    `# ${folder.name}`,
    `**Category:** ${folder.type || "topic"}`,
    `**Access:** ${scopeLabel}`,
    `**Description:** ${folder.description || `Archive dossier for ${folder.name}`}`,
    `**Last Updated:** ${formatTime(folder.updatedAt)}`,
    "",
    "## Compiled Facts"
  ];
  (folder.facts || []).forEach((f, idx) => {
    const clean = cleanFactLine(f);
    if (clean) lines.push(`${idx + 1}. ${clean}`);
  });
  return lines.join("\n");
}

async function syncFolderToDatabank(folder, chatId, userId, payload = null) {
  if (!spindle.databanks) return null;
  const uId = await ensureUserId(userId);
  try {
    const charInfo = await getActiveCharacterInfo(chatId, uId, payload);
    let rawBanks = null;
    try {
      rawBanks = await spindle.databanks.list({ userId: uId }, uId);
    } catch (e1) {
      rawBanks = await spindle.databanks.list(uId);
    }

    const banks = Array.isArray(rawBanks) ? rawBanks : (rawBanks?.databanks || rawBanks?.data || []);

    const isPrivate = folder.scope === "private" || folder.scope === "character";
    const ownerName = folder.owner || charInfo.name || "Assistant";
    const ownerId = folder.ownerId || (normalizeCharAlias(ownerName) === normalizeCharAlias(charInfo.name) ? charInfo.id : null);
    const customBank = folder.databank ? String(folder.databank).trim() : "";
    const targetBankName = customBank || (isPrivate ? `${ownerName}'s Archive` : "Archives");
    const targetBankDesc = isPrivate
      ? `Personal, private memory archive exclusively for ${ownerName}.`
      : (customBank ? `Databank for ${customBank} managed by Toolkit.` : "Shared global knowledge archives managed by Toolkit.");

    let targetBank = banks.find(b => String(b.name || "").toLowerCase().trim() === targetBankName.toLowerCase());

    if (!targetBank && spindle.databanks.create) {
      if (isPrivate && ownerId) {
        targetBank = await spindle.databanks.create({
          name: targetBankName,
          description: targetBankDesc,
          scope: "character",
          scope_id: ownerId,
          enabled: false,
          userId: uId
        }, uId);
      } else {
        targetBank = await spindle.databanks.create({
          name: targetBankName,
          description: targetBankDesc,
          scope: "global",
          enabled: false,
          userId: uId
        }, uId);
      }
      console.log(`=== ARCHIVE CREATED: ${targetBankName} ===`);
    }

    const bankId = targetBank?.id || targetBank?.databankId || targetBank?.data?.id;
    if (!bankId) return null;

    const markdown = buildFolderMarkdown(folder);
    const bytes = new TextEncoder().encode(markdown);
    const tag = formatCategoryTag(folder.type);
    const filename = `[${tag}] ${folder.name}.md`;
    const docApi = spindle.databanks.documents;

    if (docApi) {
      let existingDoc = null;
      if (docApi.list) {
        let rawDocs = null;
        try {
          rawDocs = await docApi.list(bankId, { limit: 100, userId: uId }, uId);
        } catch (e2) {
          rawDocs = await docApi.list(bankId, uId);
        }
        const docs = Array.isArray(rawDocs) ? rawDocs : (rawDocs?.data || rawDocs?.documents || []);
        existingDoc = docs.find(d => {
          const dName = String(d.filename || d.name || d.title || "")
            .toLowerCase()
            .replace(/^\[.*?\]\s*/, "")
            .replace(/\.md$/, "");
          return dName === folder.name.toLowerCase();
        });
      }

      if (existingDoc?.id && docApi.delete) {
        try {
          await docApi.delete(existingDoc.id, uId);
        } catch (e3) {
          await docApi.delete(bankId, existingDoc.id, uId);
        }
      }

      if (docApi.create) {
        await docApi.create(bankId, {
          filename,
          mime_type: "text/markdown",
          data: bytes,
          userId: uId
        }, uId);
      }
      console.log(`=== ARCHIVE SYNCED: ${filename} in ${targetBankName} (Bank ID: ${bankId}) ===`);
      return bankId;
    }
  } catch (err) {
    console.warn("Databank sync notice:", err.message, "userId:", uId);
  }
  return null;
}

function isAllowedDatabank(targetBankName, activeCharName) {
  const lower = String(targetBankName || "").toLowerCase().trim();
  if (!lower) return false;
  if (lower.endsWith("'s archive")) {
    const requestedOwner = normalizeCharAlias(lower.replace(/'s archive$/i, "").trim());
    const activeOwner = normalizeCharAlias(activeCharName || "Assistant");
    return requestedOwner === activeOwner;
  }
  return true;
}

async function saveDatabankFile({ chatId, userId, payload, databankName, fileName, fileContent, deleteFile = false }) {
  if (!spindle.databanks) return { ok: false, error: "Databanks API unavailable." };
  const uId = await ensureUserId(userId);
  const charInfo = await getActiveCharacterInfo(chatId, uId, payload);

  const targetBankName = String(databankName || "Archives").trim();
  if (!isAllowedDatabank(targetBankName, charInfo.name)) {
    return { ok: false, error: `Access denied: ${charInfo.name} cannot modify ${targetBankName}.` };
  }

  const rawFileName = String(fileName || "").trim();
  if (!rawFileName) return { ok: false, error: "file_name is required." };
  const normalizedFileName = rawFileName.toLowerCase().endsWith(".md") ? rawFileName : `${rawFileName}.md`;
  const cleanTarget = rawFileName.replace(/^\[.*?\]\s*/, "").replace(/\.md$/i, "").trim().toLowerCase();

  try {
    let rawBanks = null;
    try {
      rawBanks = await spindle.databanks.list({ userId: uId }, uId);
    } catch (e1) {
      rawBanks = await spindle.databanks.list(uId);
    }
    const banks = Array.isArray(rawBanks) ? rawBanks : (rawBanks?.databanks || rawBanks?.data || []);
    let targetBank = banks.find(b => String(b.name || "").toLowerCase().trim() === targetBankName.toLowerCase());

    if (!targetBank) {
      if (deleteFile) {
        return { ok: false, error: `Databank '${targetBankName}' not found.` };
      }
      if (spindle.databanks.create) {
        targetBank = await spindle.databanks.create({
          name: targetBankName,
          description: `Databank for ${targetBankName} managed by Toolkit.`,
          scope: "global",
          enabled: false,
          userId: uId
        }, uId);
        console.log(`=== DATABANK CREATED: ${targetBankName} ===`);
      }
    }

    const bankId = targetBank?.id || targetBank?.databankId || targetBank?.data?.id;
    if (!bankId) return { ok: false, error: `Could not resolve databank ID for '${targetBankName}'.` };

    const docApi = spindle.databanks.documents;
    if (!docApi) return { ok: false, error: "spindle.databanks.documents unavailable." };

    let existingDoc = null;
    if (docApi.list) {
      let rawDocs = null;
      try {
        rawDocs = await docApi.list(bankId, { limit: 100, userId: uId }, uId);
      } catch (e2) {
        rawDocs = await docApi.list(bankId, uId);
      }
      const docs = Array.isArray(rawDocs) ? rawDocs : (rawDocs?.data || rawDocs?.documents || []);
      existingDoc = docs.find(d => {
        const dRaw = String(d.filename || d.name || d.title || "").trim().toLowerCase();
        const dClean = dRaw.replace(/^\[.*?\]\s*/, "").replace(/\.md$/i, "").trim();
        return dRaw === normalizedFileName.toLowerCase() || dClean === cleanTarget;
      });
    }

    if (existingDoc?.id && docApi.delete) {
      try {
        await docApi.delete(existingDoc.id, uId);
      } catch (e3) {
        await docApi.delete(bankId, existingDoc.id, uId);
      }
    }

    if (deleteFile) {
      if (!existingDoc?.id) {
        return { ok: false, error: `File '${normalizedFileName}' was not found in '${targetBank.name || targetBankName}'.` };
      }
      console.log(`=== DATABANK FILE DELETED: ${normalizedFileName} from ${targetBankName} ===`);
      return {
        ok: true,
        action: "deleted",
        databank: targetBank.name || targetBankName,
        filename: existingDoc.filename || existingDoc.name || normalizedFileName
      };
    }

    const contentStr = String(fileContent ?? "");
    const bytes = new TextEncoder().encode(contentStr);
    if (docApi.create) {
      await docApi.create(bankId, {
        filename: normalizedFileName,
        mime_type: "text/markdown",
        data: bytes,
        userId: uId
      }, uId);
    }

    const lineCount = contentStr.split(/\r?\n/).length;
    console.log(`=== DATABANK FILE SAVED: ${normalizedFileName} in ${targetBankName} (${lineCount} lines) ===`);
    return {
      ok: true,
      action: existingDoc?.id ? "updated" : "created",
      databank: targetBank.name || targetBankName,
      filename: normalizedFileName,
      lines: lineCount
    };
  } catch (err) {
    console.warn("saveDatabankFile error:", err.message);
    return { ok: false, error: err.message };
  }
}

async function saveMemoryFolder({ chatId, userId, payload, folderName, folderType, folderScope, databankName, description, facts, replaceFacts }) {
  const uId = await ensureUserId(userId);
  const cleanName = String(folderName || "").trim();
  if (!cleanName) return null;

  const charInfo = await getActiveCharacterInfo(chatId, uId, payload);
  if (databankName && !isAllowedDatabank(databankName, charInfo.name)) {
    console.warn(`Blocked unauthorized databank access to ${databankName}`);
    return null;
  }

  const allFolders = await getGlobalFolders(uId, true);
  const privateKey = makeFolderKey(cleanName, "private", charInfo.name);
  const sharedKey = makeFolderKey(cleanName, "shared");

  let targetScope = "shared";
  if (folderScope) {
    const s = String(folderScope).toLowerCase().trim();
    targetScope = (s === "private" || s === "character" || s === "personal") ? "private" : "shared";
  } else if (allFolders[privateKey] && !allFolders[sharedKey]) {
    targetScope = "private";
  }

  const key = targetScope === "private" ? privateKey : sharedKey;
  const existing = allFolders[key] || {
    name: cleanName,
    type: folderType || "topic",
    scope: targetScope,
    owner: targetScope === "private" ? charInfo.name : null,
    ownerId: targetScope === "private" ? charInfo.id : null,
    databank: null,
    description: "",
    facts: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  if (folderType) existing.type = folderType;
  if (description) existing.description = description;
  if (databankName) existing.databank = String(databankName).trim();
  existing.scope = targetScope;
  existing.owner = targetScope === "private" ? (existing.owner || charInfo.name) : null;
  existing.ownerId = targetScope === "private" ? (existing.ownerId || charInfo.id) : null;

  const incomingFacts = Array.isArray(facts)
    ? facts
    : String(facts || "").split(/\n|\|/).map(s => s.trim()).filter(Boolean);

  if (replaceFacts && incomingFacts.length > 0) {
    existing.facts = [];
  }

  const seen = new Set((existing.facts || []).map(f => cleanFactLine(f).toLowerCase()));
  for (const f of incomingFacts) {
    const trimmed = cleanFactLine(f);
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      existing.facts.push(trimmed);
      seen.add(trimmed.toLowerCase());
    }
  }
  existing.updatedAt = Date.now();

  memoryFoldersCache.set(key, existing);
  allFolders[key] = existing;

  if (spindle.variables?.global?.set) {
    try {
      await spindle.variables.global.set("toolkit_folders", JSON.stringify(allFolders), uId);
    } catch (e) {
      console.warn("Global folder save warning:", e.message);
    }
  }

  // Only sync the specific folder that was updated so we never overwrite manual edits on other files!
  await syncFolderToDatabank(existing, chatId, uId, payload);

  console.log(`=== ARCHIVE FOLDER SAVED: ${cleanName} [${existing.scope}] (${existing.facts.length} total facts) ===`);
  return existing;
}

if (spindle.commands?.register) {
  try {
    spindle.commands.register([
      {
        id: "toggle-vault-mode",
        label: "Toolkit: Toggle Vault Recall Mode (Strict / All Vaults)",
        description: "Switch the current chat between searching only attached Vaults or all Vaults.",
        keywords: ["vault", "memory", "toggle", "strict", "all"],
        scope: "chat"
      }
    ]);

    spindle.commands.onInvoked(async (commandId, context) => {
      if (commandId === "toggle-vault-mode") {
        await setVaultMode(resolveChatId(context), resolveUserId(context), "toggle");
      }
    });
  } catch (err) {
    console.warn("Command registration failed:", err.message);
  }
}

if (spindle.onFrontendMessage) {
  spindle.onFrontendMessage(async (msg, contextOrUid) => {
    if (msg?.type === "TOGGLE_VAULT_MODE") {
      const uId = resolveUserId(contextOrUid) || resolveUserId(msg);
      const cId = resolveChatId(msg) || resolveChatId(contextOrUid);
      await setVaultMode(cId, uId, "toggle");
    }
  });
}

function extractKeywords(query) {
  return String(query || "")
    .toLowerCase()
    .replace(/__(toggle|all|strict)_vaults__|__list_folders__/g, " ")
    .replace(/[,?!;."']/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function matchesKeywords(text, keywords) {
  const lower = String(text || "").toLowerCase();
  return keywords.some(k => lower.includes(k));
}

function countKeywordMatches(text, keywords) {
  const lower = String(text || "").toLowerCase();
  let count = 0;
  for (const k of keywords) {
    if (lower.includes(k)) count++;
  }
  return count;
}

function formatTime(val) {
  if (!val) return null;
  const raw = Array.isArray(val) ? val[0] : val;
  if (!raw) return null;
  const num = Number(raw);
  const normalized = (!isNaN(num) && num > 0 && num < 1e11) ? num * 1000 : raw;
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return String(raw);
  return d.toLocaleString("en-US", {
    timeZone: "Asia/Jakarta",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  });
}

function getCurrentTimeReadout() {
  return new Date().toLocaleString("en-US", {
    timeZone: "Asia/Jakarta",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }) + " (UTC+7)";
}

function getMsgTimestamp(m) {
  if (!m) return null;
  return m.created_at ?? m.timestamp ?? m.createdAt ?? m.send_date ?? m.sentAt ?? m.timeRange?.[0] ?? m.updated_at ?? m.updatedAt ?? null;
}

function getMsgTimestampMs(m) {
  const raw = getMsgTimestamp(m);
  if (!raw) return 0;
  const num = Number(raw);
  if (!isNaN(num) && num > 0) return num < 1e11 ? num * 1000 : num;
  const parsed = Date.parse(String(raw));
  return isNaN(parsed) ? 0 : parsed;
}

function normalizeBridgeTitle(str) {
  return String(str || "")
    .replace(/\s*[—–-]\s*[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4}\s*$/i, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

async function listUserChatsSafe(userId) {
  if (!spindle.chats?.list) return [];
  try {
    let raw = null;
    try {
      raw = await spindle.chats.list({ limit: 200, userId }, userId);
    } catch (_) {
      raw = await spindle.chats.list(userId);
    }
    return Array.isArray(raw) ? raw : (raw?.chats || raw?.data || []);
  } catch (err) {
    console.warn("spindle.chats.list warning:", err.message);
    return [];
  }
}

function resolveVaultSourceChatId(vaultSummary, fullVault, allChats) {
  const vId = vaultSummary?.id || fullVault?.id;
  const directCandidates = [
    fullVault?.source_chat_id,
    fullVault?.sourceChatId,
    fullVault?.chat_id,
    fullVault?.chatId,
    fullVault?.origin_chat_id,
    fullVault?.originChatId,
    fullVault?.metadata?.source_chat_id,
    fullVault?.metadata?.sourceChatId,
    fullVault?.metadata?.chat_id,
    fullVault?.metadata?.chatId,
    vaultSummary?.source_chat_id,
    vaultSummary?.sourceChatId,
    vaultSummary?.chat_id,
    vaultSummary?.chatId
  ];
  for (const cand of directCandidates) {
    if (typeof cand === "string" && cand.trim() && cand.trim() !== vId) {
      return { chatId: cand.trim(), method: "metadata" };
    }
  }

  const vaultTitleNorm = normalizeBridgeTitle(fullVault?.name || vaultSummary?.name || "");
  if (!vaultTitleNorm || !Array.isArray(allChats) || allChats.length === 0) return null;

  for (const ch of allChats) {
    const cId = ch?.id || ch?.chat_id || ch?.chatId;
    if (!cId) continue;
    const cTitleNorm = normalizeBridgeTitle(ch?.title || ch?.name || "");
    if (cTitleNorm && cTitleNorm === vaultTitleNorm) {
      return { chatId: cId, method: "title-exact" };
    }
  }

  let bestPartial = null;
  let bestDiff = Infinity;
  for (const ch of allChats) {
    const cId = ch?.id || ch?.chat_id || ch?.chatId;
    if (!cId) continue;
    const cTitleNorm = normalizeBridgeTitle(ch?.title || ch?.name || "");
    if (cTitleNorm.length < 5) continue;
    if (vaultTitleNorm.includes(cTitleNorm) || cTitleNorm.includes(vaultTitleNorm)) {
      const diff = Math.abs(vaultTitleNorm.length - cTitleNorm.length);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestPartial = { chatId: cId, method: "title-partial" };
      }
    }
  }
  return bestPartial;
}

const IMAGE_NOISE_WORDS = new Set([
  "screenshot", "screenshots", "image", "images", "pic", "pics",
  "picture", "pictures", "photo", "photos", "attachment", "attachments", "shown"
]);

function compactBridgeText(text, maxChars = 0) {
  let cleaned = String(text || "");
  cleaned = cleaned.replace(/```([^\n]*)\n([\s\S]*?)```/g, (match, lang, body) => {
    if (body.length <= 250) return match;
    const preview = body.split(/\r?\n/).slice(0, 2).join("\n");
    return `\`\`\`${lang}\n${preview}\n...[code block omitted]...\n\`\`\``;
  });
  const fenceCount = (cleaned.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) {
    const lastFenceIdx = cleaned.lastIndexOf("```");
    if (cleaned.length - lastFenceIdx > 300) {
      cleaned = `${cleaned.slice(0, lastFenceIdx + 120)}\n...[unclosed code block omitted]...`;
    }
  }
  if (maxChars > 0 && cleaned.length > maxChars) {
    cleaned = `${cleaned.slice(0, maxChars)}...[trimmed]`;
  }
  return cleaned;
}

function collectMatchedChatMessages(chatMessages, query, keywords, isImgQuery, explicitUuid, imagesOnly = false, vaultTitleMatched = false) {
  if (!Array.isArray(chatMessages) || chatMessages.length === 0) return [];
  const scoredMsgs = [];
  const topicKws = (keywords || []).filter(k => k && !IMAGE_NOISE_WORDS.has(k));

  const buildMsgEntry = (m, idx, scoreVal, isLatestTail = false) => {
    const msgTime = formatTime(getMsgTimestamp(m)) || "";
    const rawMsgText = typeof m.content === "string" ? m.content : (m.mes || m.text || JSON.stringify(m.content || ""));
    const msgText = imagesOnly ? compactBridgeText(rawMsgText, 1000) : compactBridgeText(rawMsgText, 0);
    const attTag = formatAttachmentTags(m);
    const hasAtt = Boolean(attTag);
    const followUps = [];

    if (hasAtt) {
      for (let offset = 1; offset <= 3; offset++) {
        const fMsg = chatMessages[idx + offset];
        if (!fMsg) break;
        const fRole = fMsg.role || fMsg.name || (fMsg.is_user ? "User" : "Assistant");
        const fTime = formatTime(getMsgTimestamp(fMsg)) || "";
        const rawFText = typeof fMsg.content === "string" ? fMsg.content : (fMsg.mes || fMsg.text || "");
        const fText = compactBridgeText(rawFText, imagesOnly ? 600 : 1500);
        followUps.push({ msgIdx: idx + offset, role: fRole, time: fTime, text: fText });
        if (fRole.toLowerCase().includes("assistant") || fMsg.is_user === false) break;
      }
    }

    const role = m.role || m.name || (m.is_user ? "User" : "Assistant");
    const latestPrefix = isLatestTail ? "LATEST | " : "";
    let formatted = `[${latestPrefix}Message #${idx} | Time: ${msgTime} | ${role}]${attTag ? ` ${attTag}` : ""}\n${msgText}`;

    for (const f of followUps) {
      formatted += `\n ↳ [Paired #${f.msgIdx} | Time: ${f.time} | ${f.role}]\n${f.text}`;
    }

    return {
      idx,
      score: scoreVal,
      timestampMs: getMsgTimestampMs(m),
      formatted,
      attIds: extractAttachmentIds(m),
      rawText: msgText
    };
  };

  chatMessages.forEach((m, idx) => {
    const attTag = formatAttachmentTags(m);
    const hasAtt = Boolean(attTag);
    if (imagesOnly && !hasAtt) return;

    const attIds = extractAttachmentIds(m);
    const uuidHit = Boolean(explicitUuid && attIds.some(id => id.toLowerCase() === explicitUuid));
    const msgTime = formatTime(getMsgTimestamp(m)) || "";
    const msgText = compactBridgeText(
      typeof m.content === "string" ? m.content : (m.mes || m.text || JSON.stringify(m.content || "")),
      0
    );

    let followUpTextCombined = "";
    if (hasAtt) {
      for (let offset = 1; offset <= 3; offset++) {
        const fMsg = chatMessages[idx + offset];
        if (!fMsg) break;
        const fRole = fMsg.role || fMsg.name || (fMsg.is_user ? "User" : "Assistant");
        const rawFText = typeof fMsg.content === "string" ? fMsg.content : (fMsg.mes || fMsg.text || "");
        followUpTextCombined += " " + compactBridgeText(rawFText, 0);
        if (fRole.toLowerCase().includes("assistant") || fMsg.is_user === false) break;
      }
    }

    const combined = `${msgTime} ${attTag} ${msgText} ${followUpTextCombined}`;
    const activeKws = topicKws.length > 0 ? topicKws : keywords;
    const topicHits = countKeywordMatches(combined, activeKws);

    let score = 0;
    let passed = false;

    if (uuidHit) {
      score = 100 + topicHits;
      passed = true;
    } else if (imagesOnly) {
      if (topicKws.length === 0) {
        score = 1;
        passed = true;
      } else if (topicHits > 0) {
        score = topicHits * 3 + (vaultTitleMatched ? 2 : 0);
        passed = true;
      } else if (vaultTitleMatched) {
        score = 1;
        passed = true;
      }
    } else {
      score = topicHits;
      if (isImgQuery && hasAtt) {
        score = topicHits > 0 ? (topicHits * 3 + 2) : 1;
        passed = true;
      } else {
        const minRequired = hasAtt ? 1 : (activeKws.length <= 4 ? Math.max(1, activeKws.length - 1) : Math.max(2, activeKws.length - 2));
        passed = score >= minRequired;
      }
    }

    if (passed) {
      scoredMsgs.push(buildMsgEntry(m, idx, score, false));
    }
  });

  if (scoredMsgs.length === 0) return [];

  // Highest score first; NEWEST message wins ties!
  scoredMsgs.sort((a, b) => b.score - a.score || b.idx - a.idx);
  const topItems = scoredMsgs.slice(0, imagesOnly ? 3 : 5);

  if (!imagesOnly) {
    const tailStart = Math.max(0, chatMessages.length - 2);
    for (let tIdx = tailStart; tIdx < chatMessages.length; tIdx++) {
      if (!topItems.some(item => item.idx === tIdx)) {
        topItems.push(buildMsgEntry(chatMessages[tIdx], tIdx, 0, true));
      }
    }
  }

  topItems.sort((a, b) => a.idx - b.idx);
  return topItems;
}

function getChunkStartIdx(c) {
  if (!c) return undefined;
  if (Array.isArray(c.messageRange) && c.messageRange.length > 0) return c.messageRange[0];
  if (Array.isArray(c.message_range) && c.message_range.length > 0) return c.message_range[0];
  return c.startMessageIndex ?? c.messageStart ?? c.startIndex ?? c.metadata?.startIndex ?? c.messageIndex;
}

function getChunkEndIdx(c) {
  if (!c) return undefined;
  if (Array.isArray(c.messageRange) && c.messageRange.length > 1) return c.messageRange[1];
  if (Array.isArray(c.message_range) && c.message_range.length > 1) return c.message_range[1];
  return c.endMessageIndex ?? c.messageEnd ?? c.endIndex ?? c.metadata?.endIndex;
}

function summarizeShape(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") {
    return val.length > 120 ? `${val.slice(0, 100)}... [string length: ${val.length}]` : val;
  }
  if (typeof val !== "object") return val;
  if (depth > 5) return Array.isArray(val) ? `[Array(${val.length})]` : "[Object]";
  if (Array.isArray(val)) {
    return val.slice(0, 5).map(item => summarizeShape(item, depth + 1));
  }
  const out = {};
  for (const k of Object.keys(val)) {
    out[k] = summarizeShape(val[k], depth + 1);
  }
  return out;
}

async function inspectSpindle(chatId, userId, payload) {
  const describeObj = (obj) => {
    if (!obj) return null;
    const info = {};
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      info[key] = (val && typeof val === "object") ? Object.keys(val) : typeof val;
    }
    return info;
  };

  const allApis = {};
  for (const k of Object.keys(spindle)) {
    allApis[k] = (spindle[k] && typeof spindle[k] === "object") ? describeObj(spindle[k]) : typeof spindle[k];
  }

  let activeChat = null;
  let chatObj = null;
  let recentMsgs = null;
  try { activeChat = await spindle.chats?.getActive?.(userId); } catch (e) { activeChat = e.message; }
  try { chatObj = chatId ? await spindle.chats?.get?.(chatId, userId) : null; } catch (e) { chatObj = e.message; }
  try {
    const rawMsgs = chatId ? await spindle.chat?.getMessages?.(chatId, userId) : null;
    const arr = Array.isArray(rawMsgs) ? rawMsgs : (rawMsgs?.messages || rawMsgs?.data || []);
    recentMsgs = arr.slice(-4);
  } catch (e) { recentMsgs = e.message; }

  return JSON.stringify({
    spindleKeys: allApis,
    toolPayload: summarizeShape(payload),
    activeChat: summarizeShape(activeChat),
    chatObj: summarizeShape(chatObj),
    recentMessages: summarizeShape(recentMsgs)
  }, null, 2);
}

function formatAttachmentTags(m) {
  const atts = m?.extra?.attachments || m?.attachments || [];
  if (!Array.isArray(atts) || atts.length === 0) return "";
  return atts.map(a => {
    const imgId = a.image_id || a.imageId || a.id || "unknown";
    const dims = (a.width && a.height) ? ` (${a.width}x${a.height})` : "";
    const name = a.name ? ` "${a.name}"` : "";
    return `[Attached Image: ${imgId}${dims}${name}]`;
  }).join(" ");
}

function extractAttachmentIds(m) {
  const atts = m?.extra?.attachments || m?.attachments || [];
  if (!Array.isArray(atts)) return [];
  return atts.map(a => a?.image_id || a?.imageId || a?.id).filter(Boolean);
}

const imageVisionMemCache = new Map();

function isBlindVisionResponse(text) {
  if (!text) return true;
  return /\b(cannot see|can't see|no image|not attached|wasn't attached|didn't attach|upload or attach|provide the image|unable to view|don't see an image|no screenshot|empty response|returned thinking)\b/i.test(text);
}

let lastVisionScanAt = 0;

async function getVisionCacheMap(userId) {
  try {
    const raw = await spindle.variables.global.get("toolkit_image_cache", userId);
    if (raw) {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === "object") {
        const clean = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && !isBlindVisionResponse(v)) {
            clean[k] = v;
            imageVisionMemCache.set(k, v);
          } else {
            imageVisionMemCache.delete(k);
          }
        }
        return clean;
      }
    }
  } catch (_) { }
  const fallback = {};
  for (const [k, v] of imageVisionMemCache.entries()) {
    if (!isBlindVisionResponse(v)) fallback[k] = v;
  }
  return fallback;
}

async function saveVisionCacheEntry(imageId, description, userId) {
  if (isBlindVisionResponse(description)) return;
  imageVisionMemCache.set(imageId, description);
  try {
    const current = await getVisionCacheMap(userId);
    current[imageId] = description;
    await spindle.variables.global.set("toolkit_image_cache", JSON.stringify(current), userId);
  } catch (_) { }
}

let cachedModelName = null;

async function analyzeImageById(imageId, userId, contextHint = "", searchQuery = "") {
  if (!imageId) return null;
  if (imageVisionMemCache.has(imageId)) {
    const cached = imageVisionMemCache.get(imageId);
    if (!isBlindVisionResponse(cached)) return cached;
    imageVisionMemCache.delete(imageId);
  }

  const persisted = await getVisionCacheMap(userId);
  if (persisted[imageId] && !isBlindVisionResponse(persisted[imageId])) {
    return persisted[imageId];
  }

  const specificUuidMatch = String(searchQuery || "").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (specificUuidMatch && specificUuidMatch[0].toLowerCase() !== imageId.toLowerCase()) {
    return null;
  }

  if (Date.now() - lastVisionScanAt < 45000) return null;
  lastVisionScanAt = Date.now();

  if (!spindle.images?.readBinary || !spindle.generate) return null;

  try {
    let mimeType = "image/png";
    let imgMeta = null;
    if (spindle.images.get) {
      try {
        imgMeta = await spindle.images.get(imageId, userId);
        if (imgMeta?.mime_type || imgMeta?.mimeType) mimeType = imgMeta.mime_type || imgMeta.mimeType;
      } catch (_) { }
    }

    const bin = await spindle.images.readBinary(imageId, userId);
    if (!bin) return null;
    const base64 = Buffer.from(bin).toString("base64");
    const dataUrl = `data:${mimeType};base64,${base64}`;

    const promptText = "Analyze this image thoroughly. Transcribe all visible text, numbers, labels, logs, code, or UI elements accurately, and provide a clear visual description of the layout, subjects, and details shown.";

    let connId = cachedConnectionId;
    let modelName = cachedModelName;
    if ((!connId || !modelName) && spindle.connections?.list) {
      try {
        const conns = await spindle.connections.list(userId);
        const list = Array.isArray(conns) ? conns : (conns?.data || []);
        const chatConns = list.filter(c => !/embed/i.test(c?.name || "") && !/embed/i.test(c?.model || ""));
        const chosen = chatConns.find(c => c.is_default || c.isDefault) || chatConns.find(c => c.model) || list[0];
        if (chosen?.id) {
          connId = chosen.id;
          cachedConnectionId = connId;
        }
        const resolvedModel = chosen?.model || chosen?.model_id || chosen?.modelId || chosen?.default_model;
        if (resolvedModel) {
          modelName = resolvedModel;
          cachedModelName = resolvedModel;
        }
      } catch (_) { }
    }

    const attObj = {
      id: imageId,
      image_id: imageId,
      name: imgMeta?.name || "image.png",
      mime_type: mimeType,
      type: "image",
      width: imgMeta?.width,
      height: imgMeta?.height,
      data: base64
    };

    const brailleRule = "Use `\u2800` instead of ` ` for spaces in your replies.";

    const multimodalPayload = {
      userId,
      connection_id: connId,
      connectionId: connId,
      model: modelName,
      apiReasoning: false,
      reasoningEffort: "none",
      attachments: [attObj],
      messages: [
        {
          role: "system",
          content: `You are an accurate visual analysis and OCR assistant. Always fulfill the user's request completely.\n\n${brailleRule}`
        },
        {
          role: "user",
          content: [
            { type: "text", text: `${promptText}\n\n${brailleRule}` },
            { type: "image", mimeType, mime_type: mimeType, data: base64, url: dataUrl }
          ],
          attachments: [attObj]
        }
      ]
    };

    await new Promise(r => setTimeout(r, 3000));
    let visionText = "";
    const diagErrors = [];

    try {
      let res = null;
      if (typeof spindle.generate.raw === "function") {
        try {
          res = await spindle.generate.raw(multimodalPayload, userId);
        } catch (eRaw) {
          diagErrors.push(`raw: ${eRaw.message}`);
        }
      }

      visionText = typeof res === "string"
        ? res
        : (res?.content || res?.text || res?.response || res?.output || res?.result || res?.message?.content || res?.choices?.[0]?.message?.content || "");
      visionText = String(visionText || "").replace(/\u2800/g, " ").trim();
    } finally {
      await new Promise(r => setTimeout(r, 3000));
    }

    if (!isBlindVisionResponse(visionText)) {
      await saveVisionCacheEntry(imageId, visionText, userId);
      return visionText;
    }

    return `[Vision filtered/blind: "${visionText.slice(0, 160)}" | diag: ${diagErrors.join(" | ") || "none"} | rawFn: ${String(spindle.generate?.raw || "").slice(0, 240)}]`;
  } catch (err) {
    return `[Vision error: ${err.message}]`;
  }
}

function isUsefulEntity(e) {
  if (!e) return false;
  if (Array.isArray(e.facts) && e.facts.length > 0) return true;
  return false;
}

function cleanEntity(e) {
  const item = {
    name: e.name,
    type: e.entityType || e.type
  };
  if (e.aliases?.length) item.aliases = e.aliases;
  if (e.description) item.description = e.description;
  if (e.facts?.length) item.facts = e.facts;

  const msgs = e.messageIndices || e.messages || [];
  if (Array.isArray(msgs) && msgs.length > 0) {
    const nums = msgs.map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b);
    if (nums.length > 0) {
      item.messageRange = `#${nums[0]} to #${nums[nums.length - 1]} (${nums.length} mentions, latest: #${nums[nums.length - 1]})`;
    }
  } else if (e.mentionCount) {
    item.mentions = e.mentionCount;
  }

  const firstTime = formatTime(e.created_at || e.createdAt || e.firstSeenAt);
  const lastTime = formatTime(e.updated_at || e.updatedAt || e.lastSeenAt || e.lastMentionedAt);
  if (firstTime) item.firstRecorded = firstTime;
  if (lastTime && lastTime !== firstTime) item.lastUpdated = lastTime;

  return item;
}

function getChunkOrder(c) {
  if (!c) return 0;
  const start = getChunkStartIdx(c) ?? c.start_index ?? c.start_message_index ?? c.message_index;
  if (start !== undefined) return Number(start);
  const idx = c.chunk_index ?? c.chunkIndex ?? c.index ?? c.seq ?? c.sequence ?? c._arrIdx;
  if (idx !== undefined) return Number(idx);
  return 0;
}

function formatAndSortChunks(chunks) {
  const sorted = [...chunks].sort((a, b) => {
    const idxA = getChunkOrder(a);
    const idxB = getChunkOrder(b);
    if (idxA !== idxB) return idxA - idxB;
    const tA = Number(Array.isArray(a.timeRange) ? a.timeRange[0] : (a.timestamp || a.created_at || a.createdAt || 0));
    const tB = Number(Array.isArray(b.timeRange) ? b.timeRange[0] : (b.timestamp || b.created_at || b.createdAt || 0));
    return tA - tB;
  });

  return sorted.map((c, i) => {
    const parts = [];
    if (c._latestTag) parts.push(c._latestTag);
    const cIdx = c.chunk_index ?? c.chunkIndex ?? c.index ?? c._arrIdx;
    if (cIdx !== undefined) parts.push(`Chunk #${cIdx}`);

    const startMsg = getChunkStartIdx(c) ?? c.start_index ?? c.start_message_index;
    const endMsg = getChunkEndIdx(c) ?? c.end_index ?? c.end_message_index;
    if (startMsg !== undefined && endMsg !== undefined) {
      parts.push(startMsg === endMsg ? `Message #${startMsg}` : `Messages #${startMsg}-#${endMsg}`);
    } else if (startMsg !== undefined) {
      parts.push(`Message #${startMsg}`);
    }

    const timeStr = formatTime(c.timestamp || c.timeRange || c.time_range || c.created_at || c.createdAt || c.updated_at || c.updatedAt);
    if (timeStr) parts.push(`Time: ${timeStr}`);

    const header = parts.length > 0 ? `[${parts.join(" | ")}]\n` : `[Excerpt #${i + 1}]\n`;
    return header + (c.content || c.text || "");
  });
}

spindle.registerTool({
  name: "recall_memory",
  display_name: "Inline Memory Recall & Archives",
  description: "Search persistent long-term memory, Archives (shared and personal character dossiers), linked Vaults, and past chat records (including searching messages by date/time). Can also create or update an Archive folder using the optional folder_* parameters, or switch Vault Recall Mode using vault_mode.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Keywords, folder names, dates/timestamps, or topics to search (or '__list_folders__' to view accessible Archive folders, '__inspect__' to inspect APIs)."
      },
      vault_mode: {
        type: "string",
        description: "Optional: set to 'strict', 'all', or 'toggle' to change the chat's Vault Recall Mode."
      },
      folder_name: {
        type: "string",
        description: "Optional: name of an Archive folder to create or update (e.g., 'Toolkit', 'Armored Core 1', 'User')."
      },
      folder_type: {
        type: "string",
        description: "Optional: category tag for the file (e.g., 'Project', 'Game', 'Person', 'Lore')."
      },
      folder_scope: {
        type: "string",
        description: "Optional: 'shared' (saves to Global 'Archives' for all characters) or 'private' (saves to personal '<Character>'s Archive' and locks out other characters)."
      },
      folder_description: {
        type: "string",
        description: "Optional: short summary description of what this Archive folder is about."
      },
      folder_facts: {
        type: "array",
        items: { type: "string" },
        description: "Optional: array of detailed, clear bullet-point facts to save into the Archive folder."
      },
      folder_replace: {
        type: "boolean",
        description: "Optional: set to true to completely replace the folder's existing facts list with folder_facts."
      },
      databank_name: {
        type: "string",
        description: "Optional: target any specific Lumiverse Databank by name (e.g., 'Project #4', 'Toolkit', 'Castle Proxy', 'Archives'). Creates the databank with Global Injection OFF if it doesn't exist."
      },
      file_name: {
        type: "string",
        description: "Optional: filename (e.g., 'backend.js.md', 'tree_project_four.md') to create, update, or delete directly inside databank_name."
      },
      file_content: {
        type: "string",
        description: "Optional: raw markdown or code text to write directly into file_name inside databank_name (bypasses bullet-point numbering for 1-to-1 raw files)."
      },
      delete_file: {
        type: "boolean",
        description: "Optional: set to true along with databank_name and file_name to delete that document from the databank."
      }
    },
    required: ["query"]
  },
  council_eligible: true,
  inline_available: true
});

spindle.registerTool({
  name: "web_search",
  display_name: "Inline Web Search",
  description: "Toolkit smart web search (Native Google Search primary with automatic SearXNG fallback). Always prefer this tool over generic web_search for live web information, news, documentation, or factual verification.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The search query to look up on the web."
      },
      source: {
        type: "string",
        description: "Optional: 'auto' (default — uses Native Google Search when supported, with automatic SearXNG fallback) or 'searxng' (forces direct SearXNG lookup without waiting on Native search)."
      }
    },
    required: ["query"]
  },
  council_eligible: true,
  inline_available: true
});

function stripChunkOverlaps(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  const clean = [];
  let i = 0;
  while (i < lines.length) {
    let duplicateLen = 0;
    const maxWin = Math.min(45, clean.length, lines.length - i);
    for (let w = maxWin; w >= 2; w--) {
      let match = true;
      for (let k = 0; k < w; k++) {
        if (clean[clean.length - w + k].trim() !== lines[i + k].trim()) {
          match = false;
          break;
        }
      }
      // Require at least one non-trivial line so closing braces alone don't false-trigger
      if (match && lines.slice(i, i + w).some(l => l.trim().length > 12)) {
        duplicateLen = w;
        break;
      }
    }
    if (duplicateLen > 0) {
      i += duplicateLen;
    } else {
      clean.push(lines[i]);
      i++;
    }
  }
  return clean.join("\n");
}

async function getRawDatabankFiles(uId, activeCharName) {
  if (!spindle.databanks?.list || !spindle.databanks?.documents?.list) return [];
  const rawFiles = [];
  try {
    let rawBanks = null;
    try {
      rawBanks = await spindle.databanks.list({ userId: uId }, uId);
    } catch (e1) {
      rawBanks = await spindle.databanks.list(uId);
    }
    const banks = Array.isArray(rawBanks) ? rawBanks : (rawBanks?.databanks || rawBanks?.data || []);
    const charArchiveName = `${String(activeCharName || "Assistant").toLowerCase().trim()}'s archive`;
    const targetBanks = banks.filter(b => {
      const n = String(b?.name || "").toLowerCase().trim();
      if (!n) return false;
      if (n.endsWith("'s archive")) return n === charArchiveName;
      return true; // Scan 'Archives' AND any dedicated project databank!
    });

    const docApi = spindle.databanks.documents;
    for (const bank of targetBanks) {
      const bankId = bank?.id || bank?.databankId;
      if (!bankId) continue;
      let rawDocs = null;
      try {
        rawDocs = await docApi.list(bankId, { limit: 100, userId: uId }, uId);
      } catch (e2) {
        rawDocs = await docApi.list(bankId, uId);
      }
      const docs = Array.isArray(rawDocs) ? rawDocs : (rawDocs?.data || rawDocs?.documents || []);
      for (const d of docs) {
        const rawTitle = String(d.filename || d.name || d.title || "").trim();
        if (!rawTitle) continue;
        const mdText = await readDatabankDocText(docApi, bankId, d, uId);
        if (!mdText) continue;
        if (/^##\s*Compiled\s+Facts/im.test(mdText)) continue;
        const cleanName = rawTitle.replace(/^\[.*?\]\s*/, "").replace(/\.md$/i, "").trim();
        rawFiles.push({
          filename: rawTitle,
          cleanName,
          bankName: bank.name,
          content: stripChunkOverlaps(mdText)
        });
      }
    }
  } catch (err) {
    console.warn("Raw databank file scan warning:", err.message);
  }
  return rawFiles;
}

spindle.on("TOOL_INVOCATION", async (payload, eventUserId) => {
  const userId = await ensureUserId(resolveUserId(eventUserId) || resolveUserId(payload));

  if (payload.toolName === "web_search") {
    const query = String(payload.args?.query || "").trim();
    const requestedSource = String(payload.args?.source || "auto").trim().toLowerCase();
    const forceSearxng = requestedSource === "searxng";
    let lastSearchErr = null;

    if (!query) {
      return "Web search error: query cannot be empty.";
    }

    let targetConnId = payload?.connectionId || payload?.connection_id || null;
    let activeConn = null;
    let activeModel = "";
    const activeChatId = await getActiveChatId(payload.chatId || payload.chat_id, userId);

    // 1. Official Lumiverse dispatch resolver (handles hot-swapped proxies & fresh chats!)
    if (spindle.connections?.resolveDispatch) {
      for (const reqArg of [
        { chatId: activeChatId, chat_id: activeChatId, userId },
        activeChatId
      ]) {
        try {
          const resolved = await spindle.connections.resolveDispatch(reqArg, userId);
          const unwrapped = resolved?.dispatch || resolved?.data || resolved;
          const rConn = unwrapped?.connection || null;
          const rId = unwrapped?.connectionId || unwrapped?.connection_id || rConn?.id || unwrapped?.id || null;
          const rModel = unwrapped?.model || unwrapped?.modelId || unwrapped?.model_id || rConn?.model || "";
          if (rId || rConn || rModel) {
            if (rId) targetConnId = rId;
            if (rConn && typeof rConn === "object") activeConn = rConn;
            if (rModel) activeModel = String(rModel);
            break;
          }
        } catch (_) { }
      }
    }

    if (!targetConnId && cachedConnectionId) {
      targetConnId = cachedConnectionId;
    }

    // 2. Load connection list to inspect active connection metadata & model fallback
    let chatConns = [];
    if (spindle.connections?.list) {
      try {
        const connsRaw = await spindle.connections.list(userId);
        const list = Array.isArray(connsRaw) ? connsRaw : (connsRaw?.connections || connsRaw?.data || []);
        chatConns = list.filter(c => !/embed/i.test(c?.name || "") && !/embed/i.test(c?.model || ""));
      } catch (_) { }
    }

    if (targetConnId && !activeConn) {
      activeConn = chatConns.find(c => (c?.id || c?.connectionId || c?.connection_id) === targetConnId) || null;
      if (!activeConn && spindle.connections?.get) {
        try {
          const got = await spindle.connections.get(targetConnId, userId);
          activeConn = got?.connection || got?.data || got || null;
        } catch (_) { }
      }
    }

    // 3. Last-resort fallback: match most recent message's model if dispatch & cache both missed
    if (!targetConnId && !activeModel && activeChatId && spindle.chat?.getMessages) {
      try {
        const msgsRaw = await spindle.chat.getMessages(activeChatId, userId);
        const msgs = Array.isArray(msgsRaw) ? msgsRaw : (msgsRaw?.messages || msgsRaw?.data || []);
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]?.extra?.generationMetrics?.model || msgs[i]?.extra?.model || "";
          if (m) {
            activeModel = String(m);
            break;
          }
        }
      } catch (_) { }
    }

    if (!activeConn && activeModel && chatConns.length > 0) {
      activeConn = chatConns.find(c => String(c?.model || "").toLowerCase() === activeModel.toLowerCase()) || null;
      if (activeConn && !targetConnId) {
        targetConnId = activeConn.id || activeConn.connectionId || activeConn.connection_id || null;
      }
    }

    if (!activeModel && activeConn?.model) {
      activeModel = String(activeConn.model);
    }

    if (targetConnId) {
      cachedConnectionId = targetConnId;
    }

    // 4. Determine whether this connection supports Native Google Search
    const hasCustomBodyGoogleSearch = (() => {
      if (!activeConn || typeof activeConn !== "object") return null;
      const cbEnabled = activeConn.custom_body_enabled ?? activeConn.customBodyEnabled ?? activeConn.enable_custom_body ?? activeConn.useCustomBody;
      const rawBody = activeConn.custom_body ?? activeConn.customBody ?? activeConn.extra_body ?? activeConn.extraBody ?? activeConn.settings?.custom_body ?? activeConn.settings?.customBody;
      if (cbEnabled === false) return false;
      if (rawBody !== undefined && rawBody !== null && rawBody !== "") {
        const str = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);
        return /google_search|googleSearch/i.test(str);
      }
      return null;
    })();

    const modelLower = String(activeModel || "").toLowerCase();
    const isMainProxyModel = modelLower.startsWith("gemini-premium/");
    const supportsNativeSearch = hasCustomBodyGoogleSearch === true || (hasCustomBodyGoogleSearch === null && isMainProxyModel);

    if (!forceSearxng && supportsNativeSearch && spindle.generate?.quiet) {
      const NATIVE_TIMEOUT_MS = 240000; // 4 minutes ceiling before falling back to SearXNG
      const brailleRule = "Use `\u2800` instead of ` ` for spaces in your replies.";
      let timedOut = false;
      let timerId = null;

      await new Promise(r => setTimeout(r, 2000));
      try {
        const quietPromise = spindle.generate.quiet({
          userId,
          connection_id: targetConnId,
          connectionId: targetConnId,
          messages: [
            {
              role: "system",
              content: `Search the web thoroughly and provide a detailed, accurate, factual summary with key specifics, dates, and source details.\n\n${brailleRule}`
            },
            {
              role: "user",
              content: `${query}\n\n${brailleRule}`
            }
          ]
        }, userId);

        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            timedOut = true;
            reject(new Error("Native web search timed out after 240s."));
          }, NATIVE_TIMEOUT_MS);
        });

        const res = await Promise.race([quietPromise, timeoutPromise]);
        const rawText = typeof res === "string"
          ? res
          : (res?.content || res?.text || res?.response || res?.output || res?.result || res?.message?.content || res?.choices?.[0]?.message?.content || "");
        const cleanText = String(rawText || "").replace(/\u2800/g, " ").trim();

        if (cleanText.length > 0) {
          return `=== WEB SEARCH RESULTS (Native) ===\n${cleanText}`;
        }
        lastSearchErr = "Empty native search response.";
      } catch (err) {
        lastSearchErr = err?.message || String(err);
      } finally {
        if (timerId) clearTimeout(timerId);
        // Extra 5s cooldown if timed out so any closing upstream socket clears before Pass 2
        await new Promise(r => setTimeout(r, timedOut ? 5000 : 2000));
      }
    } else if (!forceSearxng && !supportsNativeSearch) {
      lastSearchErr = `Skipped native search (unsupported on active model '${activeModel || "unknown"}' / Custom Body off).`;
    }

    if (spindle.webSearch?.query) {
      try {
        const search = await spindle.webSearch.query({ query, count: 5, userId }, userId);
        const headerLabel = forceSearxng
          ? "SearXNG Direct"
          : (supportsNativeSearch ? `SearXNG Fallback | Native failed: ${lastSearchErr || "unknown"}` : "SearXNG");

        let formatted = "";
        const rawList = Array.isArray(search?.results) ? search.results : (Array.isArray(search) ? search : []);
        if (rawList.length > 0) {
          formatted = rawList.slice(0, 5).map((r, idx) => {
            const title = r.title || r.name || "Untitled";
            const url = r.url || r.link || "";
            const snippet = String(r.content || r.snippet || r.body || "").replace(/\s+/g, " ").trim().slice(0, 250);
            return `[${idx + 1}] ${title}\nURL: ${url}\n${snippet}`;
          }).join("\n\n");
        } else if (typeof search?.context === "string" && search.context.trim()) {
          formatted = search.context.trim().slice(0, 2000);
        } else {
          formatted = JSON.stringify(search).slice(0, 1000);
        }

        return `=== WEB SEARCH RESULTS (${headerLabel}) ===\n${formatted}`;
      } catch (err) {
        return `Web search failed. Native: ${lastSearchErr || "skipped"} | SearXNG: ${err.message}`;
      }
    }

    return `Web search unavailable: ${lastSearchErr || "no provider responded."}`;
  }

  if (payload.toolName !== "recall_memory") return;

  // Gentle sequential buffer to ensure upstream proxy connection slots close cleanly
  await new Promise(r => setTimeout(r, 2000));

  const query = String(payload.args?.query || "").trim();
  const requestedMode = String(payload.args?.vault_mode || "").trim().toLowerCase();
  const folderName = String(payload.args?.folder_name || "").trim();
  const databankName = String(payload.args?.databank_name || "").trim();
  const fileName = String(payload.args?.file_name || "").trim();
  const hasFileContent = payload.args?.file_content !== undefined && payload.args?.file_content !== null;
  const deleteFile = Boolean(payload.args?.delete_file);

  const chatId = await getActiveChatId(payload.chatId || payload.chat_id, userId);

  if (query === "__inspect__") {
    return "=== SPINDLE API INSPECTION ===\n" + await inspectSpindle(chatId, userId, payload);
  }

  if (query === "__time__") {
    return `[Current Time: ${getCurrentTimeReadout()}]`;
  }

  const charInfo = await getActiveCharacterInfo(chatId, userId, payload);
  const results = [];

  if (fileName && (hasFileContent || deleteFile)) {
    const fileRes = await saveDatabankFile({
      chatId,
      userId,
      payload,
      databankName: databankName || "Archives",
      fileName,
      fileContent: payload.args?.file_content,
      deleteFile
    });
    results.push(`=== DATABANK FILE OPERATION ===\n` + JSON.stringify(fileRes, null, 2));
  }

  if (folderName) {
    const savedFolder = await saveMemoryFolder({
      chatId,
      userId,
      payload,
      folderName,
      folderType: payload.args?.folder_type,
      folderScope: payload.args?.folder_scope,
      databankName: databankName || null,
      description: payload.args?.folder_description,
      facts: payload.args?.folder_facts,
      replaceFacts: Boolean(payload.args?.folder_replace)
    });
    if (savedFolder) {
      const targetLabel = savedFolder.databank || (savedFolder.scope === "private" ? `${savedFolder.owner}'s Archive` : "Archives");
      results.push(`=== ARCHIVE UPDATED: ${savedFolder.name} (${targetLabel}) ===\n` + JSON.stringify({
        name: savedFolder.name,
        type: savedFolder.type,
        scope: savedFolder.scope,
        databank: targetLabel,
        owner: savedFolder.owner,
        description: savedFolder.description,
        totalFacts: savedFolder.facts.length,
        facts: savedFolder.facts,
        lastUpdated: formatTime(savedFolder.updatedAt)
      }, null, 2));
    }
  }

  if (requestedMode === "all" || query.includes("__all_vaults__")) {
    const res = await setVaultMode(chatId, userId, "all");
    if (query === "__all_vaults__" && !folderName) return res.label;
  } else if (requestedMode === "strict" || query.includes("__strict_vaults__")) {
    const res = await setVaultMode(chatId, userId, "strict");
    if (query === "__strict_vaults__" && !folderName) return res.label;
  } else if (requestedMode === "toggle" || query.includes("__toggle_vaults__")) {
    const res = await setVaultMode(chatId, userId, "toggle");
    if (query === "__toggle_vaults__" && !folderName) return res.label;
  }

  const allFolders = await getGlobalFolders(userId);
  const accessibleFolders = Object.values(allFolders).filter(f => canCharacterAccessFolder(f, charInfo.name, charInfo.id));
  const rawFiles = await getRawDatabankFiles(userId, charInfo.name);

  if (query === "__list_folders__") {
    const nowHeader = `[Current Time: ${getCurrentTimeReadout()}]`;
    if (accessibleFolders.length === 0 && rawFiles.length === 0) return `${nowHeader}\nNo Archive folders have been created yet.`;
    return `${nowHeader}\n=== ACCESSIBLE ARCHIVE FOLDERS ===\n` + JSON.stringify({
      compiledDossiers: accessibleFolders.map(f => ({
        name: f.name,
        type: f.type,
        archive: f.scope === "private" ? `${f.owner}'s Archive` : "Archives",
        description: f.description,
        factCount: f.facts?.length || 0,
        facts: f.facts,
        lastUpdated: formatTime(f.updatedAt)
      })),
      rawFiles: rawFiles.map(rf => ({
        filename: rf.filename,
        archive: rf.bankName,
        lines: rf.content.split(/\r?\n/).length
      }))
    }, null, 2);
  }

  const keywords = extractKeywords(query);
  const vaultMode = await getVaultMode(chatId, userId);
  console.log("=== MEMORY RECALL TRIGGERED ===", query, "vaultMode:", vaultMode, "char:", charInfo.name);

  try {
    const attachedLinks = (chatId && spindle.memories?.links?.list)
      ? await spindle.memories.links.list(chatId, userId)
      : [];
    const activeLinks = (attachedLinks || []).filter(l => l.enabled !== false);

    const allVaults = spindle.memories?.vaults?.list
      ? await spindle.memories.vaults.list(userId)
      : [];
    const vaultIdMap = new Map((allVaults || []).map(v => [v.id, v]));

    const attachedVaults = [];
    const interlinkedChatIds = new Set();

    for (const link of activeLinks) {
      const vId = link.vaultId || link.targetVaultId || link.sourceVaultId || (vaultIdMap.has(link.targetId) ? link.targetId : null);
      if (vId && vaultIdMap.has(vId)) {
        attachedVaults.push(vaultIdMap.get(vId));
        continue;
      }
      const cId = link.targetChatId || link.linkedChatId || link.sourceChatId || link.targetId || (link.chatId !== chatId ? link.chatId : null);
      if (cId && cId !== chatId && !vaultIdMap.has(cId)) {
        interlinkedChatIds.add(cId);
      }
    }

    const vaultsToSearch = vaultMode === "all" ? (allVaults || []) : attachedVaults;
    const vaultNames = vaultsToSearch.length === 0
      ? "None"
      : (vaultMode === "all" && vaultsToSearch.length > 6
        ? `${vaultsToSearch.slice(0, 3).map(v => v.name).join(", ")} (+${vaultsToSearch.length - 3} more)`
        : vaultsToSearch.map(v => v.name).join(", "));
    results.unshift(`[Current Time: ${getCurrentTimeReadout()} | Vault Recall Mode: ${vaultMode.toUpperCase()} | Active Character: ${charInfo.name} | Accessible Archives: ${accessibleFolders.length} (+${rawFiles.length} Raw) | Searching Vaults (${vaultsToSearch.length}): ${vaultNames} | Active Interlinks: ${interlinkedChatIds.size}]`);

    const STOP_WORDS = new Set([
      "the", "and", "for", "with", "that", "this", "from", "what", "when", "where",
      "which", "who", "how", "why", "did", "was", "were", "are", "have", "has", "had",
      "not", "but", "you", "your", "our", "can", "will", "just", "like", "about", "into",
      "chat", "vault", "vaults", "memory", "memories", "js", "py", "md",
      "screenshot", "screenshots", "image", "images", "pic", "pics",
      "picture", "pictures", "photo", "photos", "attachment", "attachments", "shown"
    ]);
    const filteredKws = keywords.filter(k => k.length >= 2 && !STOP_WORDS.has(k));
    const activeSearchKws = filteredKws.length > 0 ? filteredKws : keywords;

    if (accessibleFolders.length > 0 && activeSearchKws.length > 0) {
      const minArchiveHits = activeSearchKws.length >= 2 ? 2 : 1;
      const matchedFolders = accessibleFolders.filter(f => {
        if (matchesKeywords(f.name, activeSearchKws)) return true;
        const haystack = `${f.description || ""} ${JSON.stringify(f.facts || [])}`;
        return countKeywordMatches(haystack, activeSearchKws) >= minArchiveHits;
      });
      if (matchedFolders.length > 0) {
        results.push("=== ARCHIVES (Compiled Dossiers) ===\n" + JSON.stringify(matchedFolders.map(f => ({
          name: f.name,
          type: f.type,
          archive: f.scope === "private" ? `${f.owner}'s Archive` : "Archives",
          description: f.description,
          facts: f.facts,
          lastUpdated: formatTime(f.updatedAt)
        })), null, 2));
      }
    }

    // Check Raw Files (like backend.js.md) only when explicitly named in query!
    let onlyQueriedRawFile = false;
    let matchedRawFile = false;
    if (rawFiles.length > 0 && keywords.length > 0) {
      const qLower = query.toLowerCase();
      for (const rf of rawFiles) {
        const fullLower = rf.cleanName.toLowerCase();
        const stemLower = fullLower.replace(/\.[a-z0-9]+$/i, "");
        if (qLower.includes(fullLower) || (stemLower.length >= 4 && qLower.includes(stemLower))) {
          matchedRawFile = true;
          const lines = rf.content.split(/\r?\n/);
          const extraKws = keywords.filter(k => k !== fullLower && k !== stemLower && !rf.filename.toLowerCase().includes(k));
          if (extraKws.length === 0) onlyQueriedRawFile = true;
          const matchedLineNums = [];
          const numberedLines = lines.map((lineText, idx) => {
            const lineNum = idx + 1;
            if (extraKws.length > 0 && extraKws.some(k => lineText.toLowerCase().includes(k))) {
              matchedLineNums.push(lineNum);
            }
            return `${lineNum}: ${lineText}`;
          });
          const matchHeader = matchedLineNums.length > 0
            ? `[Keyword matches (${extraKws.join(", ")}) on lines: ${matchedLineNums.slice(0, 80).join(", ")}]\n`
            : "";
          results.push(`=== RAW ARCHIVE FILE: ${rf.filename} (${lines.length} lines) ===\n${matchHeader}${numberedLines.join("\n")}`);
        }
      }
    }

    if (chatId && spindle.memories?.entities?.list && keywords.length > 0) {
      const localEntities = await spindle.memories.entities.list(chatId, {
        activeOnly: false,
        userId
      });
      const matchedLocal = (localEntities || [])
        .filter(isUsefulEntity)
        .filter(e => matchesKeywords(e.name, keywords) || matchesKeywords(JSON.stringify(e.facts || []), keywords) || matchesKeywords(e.description, keywords))
        .map(cleanEntity);

      if (matchedLocal.length > 0) {
        results.push("=== CURRENT CHAT ENTITIES ===\n" + JSON.stringify(matchedLocal, null, 2));
      }
    }

    // Global Top-K & Token-Budgeted Vault Search (with Vault + Chunk Recency Bias)
    const activeVaultKws = activeSearchKws;

    const MAX_CHUNKS_PER_VAULT = 2;
    const MAX_GLOBAL_VAULT_CHUNKS = 6;
    const MAX_CHUNK_CHARS = 2500;
    const MAX_TOTAL_VAULT_CHARS = 12000;

    const vaultCandidates = [];
    const vaultMetaMap = new Map();
    let entitySectionsAdded = 0;
    let latestAttachedForQuery = false;
    const totalVaults = Math.max(1, vaultsToSearch.length);

    if (!onlyQueriedRawFile && activeVaultKws.length > 0) {
      for (let vIdx = 0; vIdx < vaultsToSearch.length; vIdx++) {
        const v = vaultsToSearch[vIdx];
        const fullVault = await spindle.memories.vaults.get(v.id, userId);
        const vaultTime = formatTime(fullVault?.created_at || fullVault?.createdAt || v.created_at || v.createdAt);
        const vaultLabel = vaultTime ? `${v.name} | Snapshot: ${vaultTime}` : v.name;
        const vaultNameMatched = matchesKeywords(v.name, activeVaultKws);
        const isExplicitlyAttached = attachedVaults.some(av => av.id === v.id);
        const vaultRecencyBoost = ((totalVaults - 1 - vIdx) / totalVaults) * 2.0;
        vaultMetaMap.set(v.id, {
          summary: v,
          fullVault,
          vaultLabel,
          vaultOrder: vIdx,
          vaultNameMatched,
          isExplicitlyAttached
        });

        if (entitySectionsAdded < 2) {
          const matchedEntities = (fullVault?.entities || [])
            .filter(isUsefulEntity)
            .filter(e => matchesKeywords(e.name, activeVaultKws) || matchesKeywords(JSON.stringify(e.facts || []), activeVaultKws) || matchesKeywords(e.description, activeVaultKws))
            .slice(0, 4)
            .map(cleanEntity);

          if (matchedEntities.length > 0) {
            results.push(`=== VAULT ENTITIES (${vaultLabel}) ===\n` + JSON.stringify(matchedEntities, null, 2));
            entitySectionsAdded++;
          }
        }

        if (spindle.memories.vaults.getChunks) {
          const rawChunks = await spindle.memories.vaults.getChunks(v.id, userId);
          const chunks = (rawChunks || []).map((c, idx) => ({ ...c, _arrIdx: idx }));
          if (chunks.length === 0) continue;

          const requestedChunkNums = [...query.matchAll(/\bchunks?\s*#?(\d+)/gi)].map(m => Number(m[1]));
          const perVaultLimit = vaultNameMatched ? 4 : MAX_CHUNKS_PER_VAULT;
          const minRequiredScore = activeVaultKws.length >= 2 ? 2 : 1;
          const maxChunkOrder = Math.max(1, ...chunks.map(getChunkOrder));
          const scoredForVault = chunks
            .map(c => {
              const rawContent = String(c.content || c.text || "");
              const cIdx = Number(c.chunk_index ?? c.chunkIndex ?? c.index ?? c._arrIdx);
              const orderVal = getChunkOrder(c);
              const chunkRecencyBoost = Math.max(0, Math.min(1, orderVal / maxChunkOrder)) * 1.5;
              const chunkNumHit = vaultNameMatched && requestedChunkNums.includes(cIdx);
              const kwScore = countKeywordMatches(rawContent, activeVaultKws) + (chunkNumHit ? 20 : 0);
              return { c, kwScore, orderVal, rankScore: kwScore + chunkRecencyBoost };
            })
            .filter(item => item.kwScore >= minRequiredScore)
            .sort((a, b) => b.rankScore - a.rankScore || b.orderVal - a.orderVal)
            .slice(0, perVaultLimit);

          // Attach the latest chunk if explicitly attached OR this is the newest matching Vault
          const isNewestNamedVault = vaultNameMatched && !latestAttachedForQuery;
          if ((isExplicitlyAttached || isNewestNamedVault) && chunks.length > 0) {
            if (isNewestNamedVault) latestAttachedForQuery = true;
            const chronological = [...chunks].sort((a, b) => getChunkOrder(a) - getChunkOrder(b));
            const latestChunk = chronological[chronological.length - 1];
            if (latestChunk) {
              const lKey = latestChunk.id || latestChunk.chunk_id || latestChunk._arrIdx;
              const lOrder = getChunkOrder(latestChunk);
              const existing = scoredForVault.find(x => (x.c.id || x.c.chunk_id || x.c._arrIdx) === lKey);
              if (existing) {
                existing.c._latestTag = "LATEST IN VAULT";
                existing.rankScore += 2;
              } else {
                scoredForVault.push({
                  c: { ...latestChunk, _latestTag: "LATEST IN VAULT" },
                  kwScore: minRequiredScore + 1,
                  orderVal: lOrder,
                  rankScore: minRequiredScore + 2.5
                });
              }
            }
          }

          for (const item of scoredForVault) {
            const priorityBonus = (isExplicitlyAttached ? 3 : 0) + (vaultNameMatched ? 2 : 0) + vaultRecencyBoost;
            vaultCandidates.push({
              vaultId: v.id,
              vaultLabel,
              totalChunks: chunks.length,
              vaultOrder: vIdx,
              chunkOrder: item.orderVal,
              chunk: item.c,
              totalScore: item.rankScore + priorityBonus
            });
          }
        }
      }
    }

    if (vaultCandidates.length > 0) {
      const cleanVaultChunkText = (text) => {
        // 1. Collapse complete fenced code blocks longer than 300 chars
        let cleaned = text.replace(/```([^\n]*)\n([\s\S]*?)```/g, (match, lang, body) => {
          if (body.length <= 300) return match;
          const preview = body.split(/\r?\n/).slice(0, 2).join("\n");
          return `\`\`\`${lang}\n${preview}\n...[code block omitted to save tokens]...\n\`\`\``;
        });

        // 2. Catch unclosed code blocks (when a chunk splits mid-codeblock)
        const fenceCount = (cleaned.match(/```/g) || []).length;
        if (fenceCount % 2 === 1) {
          const lastFenceIdx = cleaned.lastIndexOf("```");
          if (cleaned.length - lastFenceIdx > 350) {
            const tailSlice = cleaned.slice(lastFenceIdx, lastFenceIdx + 160);
            cleaned = `${cleaned.slice(0, lastFenceIdx)}${tailSlice}\n...[unclosed code block omitted to save tokens]...`;
          }
        }

        // 3. If still over MAX_CHUNK_CHARS, keep head (1500) + tail (900) so bottom replies aren't lost
        if (cleaned.length > MAX_CHUNK_CHARS) {
          const head = cleaned.slice(0, 1500);
          const tail = cleaned.slice(-900);
          cleaned = `${head}\n...[middle of chunk truncated to save tokens]...\n${tail}`;
        }
        return cleaned;
      };

      vaultCandidates.sort((a, b) => b.totalScore - a.totalScore || a.vaultOrder - b.vaultOrder || b.chunkOrder - a.chunkOrder);
      const selectedGlobal = vaultCandidates.slice(0, MAX_GLOBAL_VAULT_CHUNKS);

      const groupedByVault = new Map();
      let totalCharsUsed = 0;

      for (const item of selectedGlobal) {
        if (totalCharsUsed >= MAX_TOTAL_VAULT_CHARS) break;
        const rawText = String(item.chunk.content || item.chunk.text || "");
        const clippedText = cleanVaultChunkText(rawText);

        const remainingBudget = MAX_TOTAL_VAULT_CHARS - totalCharsUsed;
        if (remainingBudget < 200) break;
        const finalText = clippedText.length > remainingBudget
          ? `${clippedText.slice(0, remainingBudget)}\n...[vault budget reached]`
          : clippedText;

        totalCharsUsed += finalText.length;
        const clippedChunk = { ...item.chunk, content: finalText, text: finalText };

        if (!groupedByVault.has(item.vaultId)) {
          groupedByVault.set(item.vaultId, {
            vaultLabel: item.vaultLabel,
            totalChunks: item.totalChunks,
            chunks: []
          });
        }
        groupedByVault.get(item.vaultId).chunks.push(clippedChunk);
      }

      for (const group of groupedByVault.values()) {
        const formattedChunks = formatAndSortChunks(group.chunks);
        results.push(`=== VAULT CHAT CHUNKS (${group.vaultLabel} | Total Chunks: ${group.totalChunks}) ===\n` + formattedChunks.join("\n---\n"));
      }
    }

    const isImgQuery = /\b(screenshot|screenshots|image|images|pic|pics|picture|pictures|photo|attachment|attachments|shown|screen|hud)\b/i.test(query);
    const uuidMatch = String(query || "").match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const explicitUuid = uuidMatch ? uuidMatch[0].toLowerCase() : null;
    const messageSectionsToRender = [];

    for (const linkedChatId of interlinkedChatIds) {
      if (keywords.length === 0) break;
      if (spindle.memories?.entities?.list) {
        const linkedEntities = await spindle.memories.entities.list(linkedChatId, {
          activeOnly: false,
          userId
        });
        const matchedEntities = (linkedEntities || [])
          .filter(isUsefulEntity)
          .filter(e => matchesKeywords(e.name, keywords) || matchesKeywords(JSON.stringify(e.facts || []), keywords) || matchesKeywords(e.description, keywords))
          .map(cleanEntity);

        if (matchedEntities.length > 0) {
          results.push(`=== INTERLINKED CHAT ENTITIES (Chat: ${linkedChatId}) ===\n` + JSON.stringify(matchedEntities, null, 2));
        }
      }

      let chatMessages = [];
      if (spindle.chat?.getMessages) {
        try {
          const rawMsgs = await spindle.chat.getMessages(linkedChatId, userId);
          chatMessages = Array.isArray(rawMsgs) ? rawMsgs : (rawMsgs?.messages || rawMsgs?.data || []);
        } catch (err) {
          console.warn("spindle.chat.getMessages failed:", err.message);
        }
      }

      if (chatMessages.length > 0) {
        const topItems = collectMatchedChatMessages(chatMessages, query, keywords, isImgQuery, explicitUuid, false);
        if (topItems.length > 0) {
          messageSectionsToRender.push({
            header: `=== INTERLINKED MESSAGES (Chat: ${linkedChatId} | Total: ${chatMessages.length}) ===`,
            items: topItems,
            priorityBonus: 2
          });
        }
      }

      if (spindle.memories?.chatMemory?.listChunks) {
        const rawChunks = await spindle.memories.chatMemory.listChunks(linkedChatId, userId);
        const chatChunks = (Array.isArray(rawChunks) ? rawChunks : (rawChunks?.chunks || [])).map((c, idx) => ({ ...c, _arrIdx: idx }));
        const enrichedChunks = chatChunks.map(c => {
          const startIdx = getChunkStartIdx(c) ?? c.start_index ?? c.start_message_index;
          const realMsg = (startIdx !== undefined && chatMessages[startIdx]) ? chatMessages[startIdx] : null;
          const realTime = getMsgTimestamp(realMsg);
          return realTime ? { ...c, timestamp: realTime } : c;
        });

        const matchedChunks = enrichedChunks
          .map(c => {
            const timeStr = formatTime(c.timestamp || c.timeRange || c.created_at || c.createdAt || c.updatedAt) || "";
            const score = countKeywordMatches(`${timeStr} ${c.content || c.text || ""}`, keywords);
            return { c, score };
          })
          .filter(item => item.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5)
          .map(item => item.c);

        if (matchedChunks.length > 0 && enrichedChunks.length > 0) {
          const chronological = [...enrichedChunks].sort((a, b) => getChunkOrder(a) - getChunkOrder(b));
          const tailChunk = chronological[chronological.length - 1];
          if (tailChunk && !matchedChunks.some(mc => (mc.id || mc._arrIdx) === (tailChunk.id || tailChunk._arrIdx))) {
            matchedChunks.push({ ...tailChunk, _latestTag: "LATEST CHUNK" });
          }
          const formattedChunks = formatAndSortChunks(matchedChunks);
          results.push(`=== INTERLINKED CHAT CHUNKS (Chat: ${linkedChatId}) ===\n` + formattedChunks.join("\n---\n"));
        }
      }
    }

    // Auto-Bridge matched Vaults -> original source chat IDs for screenshot/Vision OCR recall
    if (!onlyQueriedRawFile && (!matchedRawFile || explicitUuid) && (isImgQuery || explicitUuid) && vaultsToSearch.length > 0 && spindle.chat?.getMessages) {
      const candidateVaultIds = [];
      const addCand = (id) => {
        if (id && vaultMetaMap.has(id) && !candidateVaultIds.includes(id)) candidateVaultIds.push(id);
      };

      for (const vc of vaultCandidates.slice(0, MAX_GLOBAL_VAULT_CHUNKS)) addCand(vc.vaultId);
      for (const [id, meta] of vaultMetaMap.entries()) {
        if (meta.vaultNameMatched) addCand(id);
      }
      for (const [id, meta] of vaultMetaMap.entries()) {
        if (meta.isExplicitlyAttached) addCand(id);
      }
      if (candidateVaultIds.length === 0) {
        for (const v of vaultsToSearch.slice(0, 3)) addCand(v.id);
      }

      const bridgedChatIds = new Set();
      let cachedChatsList = null;
      let bridgedCount = 0;
      let bridgeAttempts = 0;
      const imgKws = activeVaultKws.length > 0 ? activeVaultKws : keywords;

      for (const vId of candidateVaultIds) {
        if (bridgedCount >= 3 || bridgeAttempts >= 6) break;
        const meta = vaultMetaMap.get(vId);
        if (!meta) continue;

        let bridge = resolveVaultSourceChatId(meta.summary, meta.fullVault, []);
        if (!bridge) {
          if (cachedChatsList === null) cachedChatsList = await listUserChatsSafe(userId);
          bridge = resolveVaultSourceChatId(meta.summary, meta.fullVault, cachedChatsList);
        }
        if (!bridge?.chatId || bridge.chatId === chatId || interlinkedChatIds.has(bridge.chatId) || bridgedChatIds.has(bridge.chatId)) continue;

        bridgedChatIds.add(bridge.chatId);
        bridgeAttempts++;

        let chatMessages = [];
        try {
          const rawMsgs = await spindle.chat.getMessages(bridge.chatId, userId);
          chatMessages = Array.isArray(rawMsgs) ? rawMsgs : (rawMsgs?.messages || rawMsgs?.data || []);
        } catch (err) {
          console.warn("Vault-bridge getMessages failed:", err.message);
          continue;
        }

        const topItems = collectMatchedChatMessages(chatMessages, query, imgKws, isImgQuery, explicitUuid, true, meta.vaultNameMatched);
        if (topItems.length > 0) {
          bridgedCount++;
          const hasChunkHit = vaultCandidates.some(vc => vc.vaultId === vId);
          messageSectionsToRender.push({
            header: `=== VAULT-BRIDGED IMAGES (${meta.vaultLabel} -> Chat: ${bridge.chatId} via ${bridge.method}) ===`,
            items: topItems,
            priorityBonus: (meta.vaultNameMatched ? 2 : 0) + (hasChunkHit ? 2 : 0)
          });
        }
      }
    }

    // Global Vision OCR prioritization: at most 1 live scan per turn (UUID > Score > Newest)
    if (messageSectionsToRender.length > 0 || explicitUuid) {
      const visionCache = await getVisionCacheMap(userId);
      let bestLiveTarget = null;

      for (const sec of messageSectionsToRender) {
        for (const item of sec.items) {
          for (const imgId of (item.attIds || [])) {
            if (visionCache[imgId]) continue;
            const isExactUuid = Boolean(explicitUuid && imgId.toLowerCase() === explicitUuid);
            if (!isImgQuery && !isExactUuid) continue;

            const cand = {
              imgId,
              rawText: item.rawText,
              isExactUuid,
              score: item.score + (sec.priorityBonus || 0),
              timestampMs: item.timestampMs || 0,
              idx: item.idx
            };

            if (
              !bestLiveTarget ||
              (cand.isExactUuid && !bestLiveTarget.isExactUuid) ||
              (cand.isExactUuid === bestLiveTarget.isExactUuid && (
                cand.score > bestLiveTarget.score ||
                (cand.score === bestLiveTarget.score && (
                  cand.timestampMs > bestLiveTarget.timestampMs ||
                  (cand.timestampMs === bestLiveTarget.timestampMs && cand.idx > bestLiveTarget.idx)
                ))
              ))
            ) {
              bestLiveTarget = cand;
            }
          }
        }
      }

      let liveOcrResult = null;
      if (bestLiveTarget) {
        liveOcrResult = await analyzeImageById(bestLiveTarget.imgId, userId, bestLiveTarget.rawText, query);
      }

      for (const sec of messageSectionsToRender) {
        const renderedMsgs = [];
        for (const item of sec.items) {
          let block = item.formatted;
          for (const imgId of (item.attIds || [])) {
            if (visionCache[imgId]) {
              block += `\n [Cached Vision OCR (${imgId})]:\n${visionCache[imgId]}`;
            } else if (bestLiveTarget && bestLiveTarget.imgId === imgId && liveOcrResult) {
              block += `\n [Live Vision OCR (${imgId})]:\n${liveOcrResult}`;
            }
          }
          renderedMsgs.push(block);
        }
        results.push(`${sec.header}\n` + renderedMsgs.join("\n---\n"));
      }

      // Direct UUID fallback in case the image belongs to an unmatched/deleted chat
      if (explicitUuid) {
        const alreadyShown = messageSectionsToRender.some(sec =>
          sec.items.some(item => (item.attIds || []).some(id => id.toLowerCase() === explicitUuid))
        );
        if (!alreadyShown) {
          const cachedKey = Object.keys(visionCache).find(k => k.toLowerCase() === explicitUuid);
          if (cachedKey) {
            results.push(`=== DIRECT CACHED VISION OCR (${cachedKey}) ===\n${visionCache[cachedKey]}`);
          } else if (!bestLiveTarget) {
            const directDesc = await analyzeImageById(explicitUuid, userId, "", query);
            if (directDesc) {
              results.push(`=== DIRECT VISION OCR (${explicitUuid}) ===\n${directDesc}`);
            }
          }
        }
      }
    }

    if (results.length <= 1) {
      return `${results[0]}\nNo matching memories found for "${query}".`;
    }
    return results.join("\n\n");
  } catch (error) {
    console.error("Memory recall error:", error);
    return "Memory search encountered an error: " + error.message;
  }
});