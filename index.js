require("dotenv").config();
const VERSION = "4.3.2";
const {
    MatrixClient,
    SimpleFsStorageProvider,
    AutojoinRoomsMixin,
} = require("matrix-bot-sdk");

const matrixStartupTime = Date.now();

const { readFileSync, writeFileSync, existsSync } = require("fs");

const rpsFile = "./assets/rps_scores.json";
const rpsScores = existsSync(rpsFile)
    ? JSON.parse(readFileSync(rpsFile, "utf8"))
    : {};

function saveRpsScores() {
    writeFileSync(rpsFile, JSON.stringify(rpsScores, null, 2));
}

const karmaFile = "./assets/karma.json";
const karmaScores = existsSync(karmaFile)
    ? JSON.parse(readFileSync(karmaFile, "utf8"))
    : {};
const karmaCooldowns = new Map();

function saveKarma() {
    writeFileSync(karmaFile, JSON.stringify(karmaScores, null, 2));
}

function handleKarmaMessage(bot, event) {
    // Matches standalone "something++" or "something--" (2 to 25 chars, letters/numbers/underscores/hyphens)
    const match = event.message.match(
        /(?:^|\s)([a-zA-Z0-9_-]{2,25})\+\+(?=\s|$)/,
    );
    if (!match) return;

    const edgyRegex = /^<.+@EdgyIRC>/;

    if (edgyRegex.test(event.message)) return;

    const target = match[1];
    const action = match[2];
    const key = target.toLowerCase();
    const network = event.networkName || "Unknown";

    // Prevent self-karma
    if (key === event.nick.toLowerCase()) {
        bot.notice(event.nick, "Nice try, you can't change your own karma!");
        return;
    }

    // Cooldown check (uses your existing cooldownTime)
    const now = Date.now();
    const cooldownKey = `${network}:${event.nick.toLowerCase()}`;
    const lastUsed = karmaCooldowns.get(cooldownKey) || 0;
    if (!isAuthorised(event) && now - lastUsed < cooldownTime) {
        return; // Silently ignore spam
    }
    karmaCooldowns.set(cooldownKey, now);

    if (!karmaScores[network]) karmaScores[network] = {};
    if (!karmaScores[network][key]) {
        karmaScores[network][key] = { name: target, score: 0 };
    }

    karmaScores[network][key].score += 1;
    saveKarma();

    const currentScore = karmaScores[network][key].score;
    bot.say(event.target, `${target} now has ${currentScore} karma.`);
}

const linkPreviewCache = new Map();
const linkChannelCooldowns = new Map();
const LINK_CACHE_TTL_MS = 5 * 60 * 1000;
const LINK_CHANNEL_COOLDOWN_MS = 5000;
const MAX_HTML_BYTES = 250 * 1024;

function extractFirstHttpUrl(message) {
    const match = String(message || "").match(/https?:\/\/[^\s<>"]+/i);
    if (!match) return null;

    const cleaned = match[0].replace(/[)\],.!?]+$/, "");
    try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return null;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

function extractMetaContent(html, attrName, attrValue) {
    const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escapedVal = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const patterns = [
        new RegExp(
            `<meta[^>]*\\b${escapedAttr}=["']${escapedVal}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>`,
            "i",
        ),
        new RegExp(
            `<meta[^>]*\\bcontent=["']([^"']*)["'][^>]*\\b${escapedAttr}=["']${escapedVal}["'][^>]*>`,
            "i",
        ),
    ];

    for (const re of patterns) {
        const m = html.match(re);
        if (m && m[1]) return m[1];
    }
    return "";
}

function cleanSnippet(text, maxLen = 200) {
    const normalized = decodeHtml(String(text || ""))
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!normalized) return "";
    return normalized.length > maxLen
        ? `${normalized.slice(0, maxLen - 3).trimEnd()}...`
        : normalized;
}

async function fetchLinkSummary(url) {
    const now = Date.now();
    const cached = linkPreviewCache.get(url);
    if (cached && now - cached.ts < LINK_CACHE_TTL_MS) {
        return cached.summary;
    }

    const res = await fetch(url, {
        signal: AbortSignal.timeout(5000),
        redirect: "follow",
        headers: {
            "User-Agent": `BuddyIRCBot/${VERSION} (IRC Link Preview)`,
            Accept: "text/html,application/xhtml+xml",
        },
    });

    if (!res.ok) return null;

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("text/html")) return null;

    const reader = res.body?.getReader();
    if (!reader) return null;

    const chunks = [];
    let totalBytes = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_HTML_BYTES) {
            chunks.push(
                value.subarray(
                    0,
                    Math.max(
                        0,
                        MAX_HTML_BYTES - (totalBytes - value.byteLength),
                    ),
                ),
            );
            await reader.cancel().catch(() => {});
            break;
        }
        chunks.push(value);
    }

    const html = Buffer.concat(chunks).toString("utf8");

    const rawTitle =
        extractMetaContent(html, "property", "og:title") ||
        extractMetaContent(html, "name", "twitter:title") ||
        (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");

    const rawDesc =
        extractMetaContent(html, "property", "og:description") ||
        extractMetaContent(html, "name", "description") ||
        extractMetaContent(html, "name", "twitter:description") ||
        "";

    const title = cleanSnippet(rawTitle, 110);
    const description = cleanSnippet(rawDesc, 200);

    if (!title && !description) return null;

    const host = new URL(res.url || url).hostname.replace(/^www\./, "");
    const summary = description
        ? `🔗 [${title || host}] ${description}`
        : `🔗 [${title}] (${host})`;

    linkPreviewCache.set(url, { ts: now, summary });
    return summary;
}

async function handleIrcLinkPreview(bot, event, activePrefix) {
    if (event.networkName === "Discord") return;
    if (!event.target || !String(event.target).startsWith("#")) return;
    if (relays.includes(event.nick)) return;

    const trimmed = String(event.message || "").trim();
    if (!trimmed || trimmed.startsWith(activePrefix)) return;

    const url = extractFirstHttpUrl(trimmed);
    if (!url) return;

    const now = Date.now();
    const chanKey = `${event.networkName || "Unknown"}:${String(event.target).toLowerCase()}`;
    const lastSent = linkChannelCooldowns.get(chanKey) || 0;
    if (now - lastSent < LINK_CHANNEL_COOLDOWN_MS) {
        return;
    }

    try {
        const summary = await fetchLinkSummary(url);
        if (!summary) return;
        linkChannelCooldowns.set(chanKey, now);
        bot.say(event.target, summary);
    } catch {
        // Silently ignore network errors, timeouts, and blocked hosts
    }
}

const staffFile = "./assets/staff.json";
const defaultStaffData = existsSync(staffFile)
    ? JSON.parse(readFileSync(staffFile, "utf8"))
    : {};

// Normalize structure: { [networkName]: { staff: [...], admins: [...] } }
const networkStaff = {};
for (const [net, cfg] of Object.entries(defaultStaffData)) {
    networkStaff[net] = {
        staff: Array.isArray(cfg?.staff)
            ? cfg.staff
                  .map((s) => String(s).trim().toLowerCase())
                  .filter(Boolean)
            : [],
        admins: Array.isArray(cfg?.admins)
            ? cfg.admins
                  .map((s) => String(s).trim().toLowerCase())
                  .filter(Boolean)
            : [],
    };
}

function saveStaffData() {
    writeFileSync(staffFile, JSON.stringify(networkStaff, null, 2));
}

const envGodUsers = (process.env.GOD_USERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

function isAccountGod(account) {
    if (!account) return false;
    return envGodUsers.includes(String(account).trim().toLowerCase());
}

function isGod(event) {
    const net = event.networkName || "Unknown";
    if (net === "Discord") {
        const discordId = String(
            event.account || event.nick || "",
        ).toLowerCase();
        return isAccountGod(discordId);
    }
    if (!event.account) return false;
    return isAccountGod(event.account);
}

function checkIrcGod(bot, event, callback) {
    checkIrcAccount(
        bot,
        event,
        (_net, acct) => isAccountGod(acct),
        (allowed, acct) => callback(allowed, acct),
    );
}

const envAuthorisedUsers = (process.env.AUTHORISED_USERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

const envAdminUsers = (process.env.ADMIN_USERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

function ensureNetworkEntry(networkName) {
    const net = networkName || "Unknown";
    if (!networkStaff[net]) {
        networkStaff[net] = { staff: [], admins: [] };
    }
    return networkStaff[net];
}

function getNetworkStaffList(networkName) {
    const net = networkName || "Unknown";
    const entry = networkStaff[net] || { staff: [], admins: [] };
    return Array.from(
        new Set([
            ...envAuthorisedUsers,
            ...envAdminUsers,
            ...entry.staff,
            ...entry.admins,
        ]),
    );
}

function getNetworkAdminList(networkName) {
    const net = networkName || "Unknown";
    const entry = networkStaff[net] || { staff: [], admins: [] };
    return Array.from(new Set([...envAdminUsers, ...entry.admins]));
}

const irc = require("irc-framework");
const { Client, Events, GatewayIntentBits } = require("discord.js");

const jokeData = readFileSync("./assets/jokes.json");
const jokes = JSON.parse(jokeData);
const timezoneData = readFileSync("./assets/timezones.json");
const timezones = JSON.parse(timezoneData);

const activeTrivia = new Map();

function decodeHtml(text) {
    return text
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&rsquo;/g, "'")
        .replace(/&ldquo;/g, '"')
        .replace(/&rdquo;/g, '"');
}

function normalizeAnswer(text) {
    return decodeHtml(String(text || ""))
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "") // strip accents
        .toLowerCase()
        .replace(/^(the|a|an)\s+/i, "") // drop leading articles
        .replace(/[^a-z0-9\s]/g, " ") // replace punctuation with spaces
        .replace(/\s+/g, " ")
        .trim();
}

function handleTriviaGuess(bot, event) {
    if (relays.includes(event.nick)) return;

    const network = event.networkName || "Unknown";
    const channelKey = `${network}:${event.target}`;
    const game = activeTrivia.get(channelKey);
    if (!game) return;

    const guessNorm = normalizeAnswer(event.message);
    if (!guessNorm) return;

    // Avoid accidentally matching a command like "+trivia"
    const activePrefix = getPrefix(event);

    if (event.message.trim().startsWith(activePrefix)) return;

    if (guessNorm === game.normalizedAnswer) {
        clearTimeout(game.timer);
        activeTrivia.delete(channelKey);
        bot.say(
            event.target,
            `🎉 ${event.nick} got it! The answer was: ${game.correctAnswer}`,
        );
    }
}

const MESSAGE_HISTORY_LIMIT = 20;
const recentMessages = new Map(); // channelKey -> Array<{ nick, message, ts }>

function getChannelHistoryKey(event) {
    const net = event.networkName || "Unknown";
    if (net === "Discord") {
        return event.guildId
            ? `discord:${event.guildId}:${event.target}`
            : `discord:dm:${event.target}`;
    }
    return `${net}:${String(event.target || "").toLowerCase()}`;
}

function recordRecentMessage(event) {
    const text = String(event.message || "");
    if (!text.trim()) return;
    if (relays.includes(event.nick)) return;

    const key = getChannelHistoryKey(event);
    const list = recentMessages.get(key) || [];
    list.push({
        nick: event.nick,
        message: text,
        ts: Date.now(),
    });
    if (list.length > MESSAGE_HISTORY_LIMIT) {
        list.splice(0, list.length - MESSAGE_HISTORY_LIMIT);
    }
    recentMessages.set(key, list);
}

function parseLiteralCorrection(message) {
    const trimmed = String(message || "").trim();
    // Matches s/<find>/<replace>[/<optional trailing delimiter>] with escaped delimiters
    const match = trimmed.match(
        /^s([^a-zA-Z0-9\s\\])((?:\\.|(?!\1).)+)\1((?:\\.|(?!\1).)*)(?:\1)?$/,
    );
    if (!match) return null;

    const delim = match[1];
    const unescapeDelim = (s) => s.split(`\\${delim}`).join(delim);

    return {
        find: unescapeDelim(match[2]),
        replace: unescapeDelim(match[3]),
    };
}

function handleVimCorrection(bot, event) {
    const parsed = parseLiteralCorrection(event.message);
    if (!parsed) return false;

    const key = getChannelHistoryKey(event);
    const history = recentMessages.get(key) || [];
    if (history.length === 0) return true;

    // Search newest to oldest; only replace the first matching message (and only its first occurrence)
    for (let i = history.length - 1; i >= 0; i--) {
        const entry = history[i];
        const idx = entry.message.indexOf(parsed.find);
        if (idx === -1) continue;

        const updated =
            entry.message.slice(0, idx) +
            parsed.replace +
            entry.message.slice(idx + parsed.find.length);

        const sameAuthor =
            String(entry.nick || "").toLowerCase() ===
            String(event.nick || "").toLowerCase();

        const prefix = sameAuthor
            ? `${event.nick} meant to say: `
            : `${event.nick} thinks ${entry.nick} meant to say: `;

        bot.say(event.target, `${prefix}${updated}`);
        entry.message = updated;
        return true;
    }

    return true;
}

const defaultPrefix = "+";
const prefixesFile = "./assets/prefixes.json";
const customPrefixes = existsSync(prefixesFile)
    ? new Map(Object.entries(JSON.parse(readFileSync(prefixesFile, "utf8"))))
    : new Map();

function savePrefixes() {
    writeFileSync(
        prefixesFile,
        JSON.stringify(Object.fromEntries(customPrefixes), null, 2),
    );
}

function getPrefixKey(event) {
    const net = event.networkName || "Unknown";
    if (net === "Discord") {
        return event.guildId
            ? `discord:${event.guildId}`
            : `discord:dm:${event.target}`;
    }
    // On IRC, event.target is the channel (e.g. "#test") or a user's nick in PMs
    return `${net}:${String(event.target || "").toLowerCase()}`;
}

function getPrefix(event) {
    const key = getPrefixKey(event);
    return customPrefixes.get(key) || defaultPrefix;
}

const ALLOWED_PREFIXES = new Set(["+", "=", "!", ".", ",", "?"]);

function validatePrefix(candidate) {
    if (!ALLOWED_PREFIXES.has(candidate)) {
        return {
            valid: false,
            reason: "Prefix must be one of: +, =, !, ., or ,.",
        };
    }
    return { valid: true, prefix: candidate };
}

function setPrefix(event, newPrefix) {
    const key = getPrefixKey(event);
    if (newPrefix === defaultPrefix) {
        customPrefixes.delete(key);
    } else {
        customPrefixes.set(key, newPrefix);
    }
    savePrefixes();
}

const cooldownTime = 10000;

const userCooldowns = new Map();
const warnsFile = "./assets/warns.json";
const WARN_TTL_MS = 24 * 60 * 60 * 1000;
const WARN_BAN_TTL_MS = 24 * 60 * 60 * 1000;

function formatDuration(ms) {
    const totalSeconds = Math.max(1, Math.round(ms / 1000));
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const parts = [];
    if (days > 0) parts.push(`${days} ${days === 1 ? "day" : "days"}`);
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
    if (minutes > 0)
        parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
    if (seconds > 0 && parts.length === 0) {
        parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
    }

    return parts.join(", ");
}

function pruneWarns(data) {
    const cutoff = Date.now() - WARN_TTL_MS;
    const cleaned = {};

    for (const [user, timestamps] of Object.entries(data || {})) {
        if (!Array.isArray(timestamps)) continue;
        const active = timestamps.filter(
            (ts) => typeof ts === "number" && ts > cutoff,
        );
        if (active.length > 0) {
            cleaned[user] = active;
        }
    }

    return cleaned;
}

let userWarns = existsSync(warnsFile)
    ? pruneWarns(JSON.parse(readFileSync(warnsFile, "utf8")))
    : {};

function saveWarns() {
    userWarns = pruneWarns(userWarns);
    writeFileSync(warnsFile, JSON.stringify(userWarns, null, 2));
}

setInterval(
    () => {
        saveWarns();
    },
    60 * 60 * 1000,
);

const ircClients = new Map();
const warnBansFile = "./assets/warn_bans.json";

let warnBans = existsSync(warnBansFile)
    ? JSON.parse(readFileSync(warnBansFile, "utf8"))
    : [];

function saveWarnBans() {
    writeFileSync(warnBansFile, JSON.stringify(warnBans, null, 2));
}

function recordWarningBan(network, channel, targetUser, banTarget) {
    if (!channel || !String(channel).startsWith("#")) return;

    const now = Date.now();
    // Avoid duplicate active entries for the same network/channel/mask
    const existingIdx = warnBans.findIndex(
        (b) =>
            b.network === network &&
            b.channel.toLowerCase() === channel.toLowerCase() &&
            b.banTarget.toLowerCase() === banTarget.toLowerCase(),
    );

    const entry = {
        network,
        channel,
        user: targetUser,
        banTarget,
        createdAt: now,
        expiresAt: now + WARN_BAN_TTL_MS,
    };

    if (existingIdx !== -1) {
        warnBans[existingIdx] = entry;
    } else {
        warnBans.push(entry);
    }
    saveWarnBans();
}

function processExpiredWarningBans() {
    if (!Array.isArray(warnBans) || warnBans.length === 0) return;

    const now = Date.now();
    const remaining = [];
    let changed = false;

    for (const ban of warnBans) {
        if (now < ban.expiresAt) {
            remaining.push(ban);
            continue;
        }

        const bot = ircClients.get(ban.network);
        if (bot && typeof bot.mode === "function") {
            console.log(
                `[${ban.network}] Warning ban expired for ${ban.user} in ${ban.channel}; removing ${ban.banTarget}`,
            );
            bot.mode(ban.channel, "-b", ban.banTarget);
            changed = true;
        } else {
            // Keep it queued if that IRC client isn't connected yet
            remaining.push(ban);
        }
    }

    if (changed || remaining.length !== warnBans.length) {
        warnBans = remaining;
        saveWarnBans();
    }
}

// Check every minute for expired warning bans
setInterval(processExpiredWarningBans, 60 * 1000);

// The variables below should hold an array, empty or otherwise
function isAccountStaff(networkName, account) {
    if (!account) return false;
    const acct = String(account).trim().toLowerCase();
    return getNetworkStaffList(networkName).includes(acct);
}

function isAccountAdmin(networkName, account) {
    if (!account) return false;
    const acct = String(account).trim().toLowerCase();
    return getNetworkAdminList(networkName).includes(acct);
}

// Synchronous check used where `event.account` is already known (or on Discord fallback)
function isAuthorised(event) {
    const net = event.networkName || "Unknown";
    if (net === "Discord") {
        const discordId = String(
            event.account || event.nick || "",
        ).toLowerCase();
        return isAccountStaff(net, discordId);
    }
    if (!event.account) return false;
    return isAccountStaff(net, event.account);
}

function isAdmin(event) {
    const net = event.networkName || "Unknown";
    if (net === "Discord") {
        const discordId = String(
            event.account || event.nick || "",
        ).toLowerCase();
        return isAccountAdmin(net, discordId);
    }
    if (!event.account) return false;
    return isAccountAdmin(net, event.account);
}

// Resolves SASL/NickServ account on IRC (via event.account or WHOIS) and checks predicate
function checkIrcAccount(bot, event, predicate, callback) {
    const net = event.networkName || "Unknown";

    if (event.account) {
        return callback(
            predicate(net, event.account),
            String(event.account).toLowerCase(),
        );
    }

    if (typeof bot.whois !== "function") {
        return callback(false, "");
    }

    bot.whois(event.nick, (info) => {
        const acct =
            info && info.account
                ? String(info.account).trim().toLowerCase()
                : "";
        if (!acct) {
            return callback(false, "");
        }
        // Cache resolved account onto event so downstream handlers don't repeat WHOIS
        event.account = acct;
        callback(predicate(net, acct), acct);
    });
}

function checkIrcAuthorised(bot, event, callback) {
    checkIrcAccount(bot, event, isAccountStaff, (allowed) => callback(allowed));
}

function checkIrcAdmin(bot, event, callback) {
    checkIrcAccount(bot, event, isAccountAdmin, (allowed, acct) =>
        callback(allowed, acct),
    );
}

const relays = process.env.RELAYS.split(", ");

function getRandomJoke(jokes) {
    const num = Math.floor(Math.random() * jokes.length);
    const joke = jokes[num];
    return joke;
}

function getTimezones() {
    let timezoneKeys = Object.keys(timezones);
    timezoneKeys.sort().join(", ");
    timezoneKeys = timezoneKeys.join(", ");
    return timezoneKeys;
}

const commands = {
    cmds: {
        description: "Shows a list of all available commands",
        usage: [
            `Syntax: ${defaultPrefix}commands`,
            `Example: ${defaultPrefix}commands`,
        ],
        response: (bot, event, args) => {
            const sendList = (isStaff) => {
                const availableCmds = Object.keys(commands).filter(
                    (cmdName) => {
                        const cmd = commands[cmdName];
                        if (cmd.isRestricted && !isStaff) {
                            return false;
                        }
                        return true;
                    },
                );

                availableCmds.sort();
                const commandList = availableCmds
                    .map((cmd) => `${defaultPrefix}${cmd}`)
                    .join(", ");

                bot.say(event.nick, `Available commands: ${commandList}`);
                bot.say(
                    event.nick,
                    `Type ${defaultPrefix}help <command> for more info on a specific command.`,
                );
            };

            if (event.networkName !== "Discord") {
                checkIrcAuthorised(bot, event, (isStaff) => sendList(isStaff));
            } else {
                sendList(isAuthorised(event));
            }
        },
        numOfParams: 0,
        isRestricted: false,
    },
    staffadd: {
        description:
            "Add a logged-in user's account to the staff list for this network",
        usage: [
            `Syntax: ${defaultPrefix}staffadd <nick>`,
            `Example: ${defaultPrefix}staffadd alice`,
        ],
        response: (bot, event, args) => {
            const targetNick = String(args[1] || "").trim();
            const net = event.networkName || "Unknown";

            if (!targetNick) {
                bot.say(event.nick, `Syntax: ${defaultPrefix}staffadd <nick>`);
                return;
            }

            if (net === "Discord" || typeof bot.whois !== "function") {
                bot.say(
                    event.target,
                    `Account resolution isn't available on ${net}.`,
                );
                return;
            }

            bot.whois(targetNick, (info) => {
                const rawAccount =
                    info && info.account ? String(info.account).trim() : "";
                const targetAccount = rawAccount.toLowerCase();

                if (
                    !targetAccount ||
                    targetAccount === "*" ||
                    targetAccount === "0"
                ) {
                    bot.say(
                        event.target,
                        `"${targetNick}" is either offline or not logged in to a registered account. Nothing was added.`,
                    );
                    return;
                }

                if (getNetworkStaffList(net).includes(targetAccount)) {
                    bot.say(
                        event.nick,
                        `Account "${targetAccount}" is already authorised on ${net}.`,
                    );
                    return;
                }

                const entry = ensureNetworkEntry(net);
                entry.staff.push(targetAccount);
                saveStaffData();

                console.log(
                    `Added account "${targetAccount}" (via nick "${targetNick}") to staff on ${net} by ${event.nick}`,
                );
                bot.say(
                    event.target,
                    `Added account "${targetAccount}" (for ${targetNick}) to staff on ${net}.`,
                );
            });
        },
        numOfParams: 1,
        isRestricted: true,
        requiredLevel: "admin",
    },
    staffrm: {
        description:
            "Remove a SASL account or current nick's account from the staff list for this network",
        usage: [
            `Syntax: ${defaultPrefix}staffrm <sasl_account_or_nick>`,
            `Example: ${defaultPrefix}staffrm alice_acct`,
        ],
        response: (bot, event, args) => {
            const rawInput = String(args[1] || "").trim();
            const net = event.networkName || "Unknown";

            if (!rawInput) {
                bot.say(
                    event.nick,
                    `Syntax: ${defaultPrefix}staffrm <sasl_account_or_nick>`,
                );
                return;
            }

            const removeAccount = (targetAccount) => {
                if (
                    envAuthorisedUsers.includes(targetAccount) ||
                    envAdminUsers.includes(targetAccount)
                ) {
                    bot.say(
                        event.nick,
                        `Cannot remove "${targetAccount}" because they are configured via environment variables.`,
                    );
                    return;
                }

                if (getNetworkAdminList(net).includes(targetAccount)) {
                    bot.say(
                        event.nick,
                        `Cannot remove "${targetAccount}" because they have admin privileges on ${net}.`,
                    );
                    return;
                }

                const entry = ensureNetworkEntry(net);
                const idx = entry.staff.indexOf(targetAccount);
                if (idx === -1) {
                    bot.say(
                        event.nick,
                        `"${targetAccount}" is not in the dynamic staff list for ${net}.`,
                    );
                    return;
                }

                entry.staff.splice(idx, 1);
                saveStaffData();

                console.log(
                    `Removed SASL account "${targetAccount}" from staff on ${net} by ${event.nick}`,
                );
                bot.say(
                    event.target,
                    `Removed SASL account "${targetAccount}" from staff on ${net}.`,
                );
            };

            const lowered = rawInput.toLowerCase();
            const entry = ensureNetworkEntry(net);

            if (
                entry.staff.includes(lowered) ||
                net === "Discord" ||
                typeof bot.whois !== "function"
            ) {
                removeAccount(lowered);
                return;
            }

            bot.whois(rawInput, (info) => {
                const acct =
                    info &&
                    info.account &&
                    info.account !== "*" &&
                    info.account !== "0"
                        ? String(info.account).trim().toLowerCase()
                        : "";
                removeAccount(acct || lowered);
            });
        },
        numOfParams: 1,
        isRestricted: true,
        requiredLevel: "admin",
    },
    joke: {
        description: "Tells a joke",
        usage: [
            `Syntax: ${defaultPrefix}joke`,
            `Example: ${defaultPrefix}joke`,
        ],
        response: (bot, event, args) => {
            const joke = getRandomJoke(jokes);

            bot.say(event.target, joke.setup);
            bot.say(event.target, joke.punchline);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    trivia: {
        description:
            "Starts a channel-wide trivia question—type your answer in chat (30s to answer)",
        usage: [
            `Syntax: ${defaultPrefix}trivia`,
            `Example: ${defaultPrefix}trivia`,
        ],
        response: async (bot, event) => {
            const network = event.networkName || "Unknown";
            const channelKey = `${network}:${event.target}`;

            if (activeTrivia.has(channelKey)) {
                const current = activeTrivia.get(channelKey);
                bot.say(
                    event.target,
                    `❓ A trivia question is already active: [${current.category}] ${current.question}`,
                );
                return;
            }

            const sleep = (ms) =>
                new Promise((resolve) => setTimeout(resolve, ms));

            try {
                const host = "opentdb.com";
                const endpoint = "/api.php?amount=1";
                let item = null;
                let question = "";
                let type = "";

                const maxAttempts = 5;
                const retryDelayMs = 1500;

                for (let attempt = 0; attempt < maxAttempts; attempt++) {
                    if (attempt > 0) {
                        await sleep(retryDelayMs);
                    }

                    const res = await fetch(`https://${host}${endpoint}`, {
                        headers: {
                            Accept: "application/json",
                            "User-Agent": "BuddyIRCBot/1.7",
                        },
                    });
                    const data = await res.json();
                    const candidate = data.results?.at(0);

                    if (!candidate) continue;

                    const candidateType = candidate.type;
                    const rawQuestion = decodeHtml(candidate.question);
                    const formattedQuestion =
                        candidateType === "boolean"
                            ? `True or False: ${rawQuestion}`
                            : rawQuestion;

                    if (
                        /which of (these|the following)/i.test(
                            formattedQuestion,
                        )
                    ) {
                        continue; // Pause briefly, then fetch another question
                    }

                    item = candidate;
                    type = candidateType;
                    question = formattedQuestion;
                    break;
                }

                if (!item) {
                    bot.notice(
                        event.nick,
                        "Could not find a suitable trivia question right now. Try again shortly.",
                    );
                    return;
                }

                const category = decodeHtml(item.category);
                const correctAnswer = decodeHtml(item.correct_answer);
                const normalizedAnswer = normalizeAnswer(correctAnswer);

                const timer = setTimeout(() => {
                    if (activeTrivia.has(channelKey)) {
                        activeTrivia.delete(channelKey);
                        bot.say(
                            event.target,
                            `⏰ Time's up! The answer was: ${correctAnswer}`,
                        );
                    }
                }, 30000);

                activeTrivia.set(channelKey, {
                    category,
                    question,
                    correctAnswer,
                    normalizedAnswer,
                    timer,
                });

                bot.say(event.target, `❓ [${category}] ${question}`);
                bot.say(
                    event.target,
                    type === "boolean"
                        ? `💬 Reply True or False within 30 seconds!`
                        : `💬 Type your answer in chat within 30 seconds!`,
                );
            } catch (err) {
                console.error("Trivia fetch error:", err);
                bot.notice(
                    event.nick,
                    "Could not reach the trivia service right now.",
                );
            }
        },
        numOfParams: 0,
        isRestricted: false,
    },
    weather: {
        description: "Shows the current weather for a city",
        usage: [
            `Syntax: ${defaultPrefix}weather <city>`,
            `Example: ${defaultPrefix}weather London`,
        ],
        response: async (bot, event, args) => {
            const city = args.slice(1).join(" ").trim();
            try {
                const url =
                    "https://wttr.in/" +
                    encodeURIComponent(city) +
                    "?format=%l:+%c+%t+(feels+like+%f),+%w+wind,+%h+humidity";

                const res = await fetch(url, {
                    headers: { "User-Agent": "BuddyIRCBot/1.7" },
                });

                if (!res.ok) {
                    bot.say(
                        event.target,
                        `🌦️ Could not find weather for "${city}".`,
                    );
                    return;
                }

                const report = (await res.text()).trim();
                bot.say(event.target, `🌦️ ${report}`);
            } catch (err) {
                console.error("Weather fetch error:", err);
                bot.notice(
                    event.nick,
                    "Could not reach the weather service right now.",
                );
            }
        },
        numOfParams: 1,
        isRestricted: false,
    },
    wiki: {
        description: "Fetches a short Wikipedia summary for a topic",
        usage: [
            `Syntax: ${defaultPrefix}wiki <topic>`,
            `Example: ${defaultPrefix}wiki Alan Turing`,
        ],
        response: async (bot, event, args) => {
            const query = args.slice(1).join(" ");
            try {
                const res = await fetch(
                    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`,
                    {
                        headers: {
                            "User-Agent":
                                "IRC-Discord-Bot/1.0 (https://github.com)",
                            Accept: "application/json",
                        },
                    },
                );

                if (res.status === 404) {
                    bot.say(
                        event.target,
                        `📚 No Wikipedia article found for "${query}".`,
                    );
                    return;
                }

                if (!res.ok) {
                    bot.notice(
                        event.nick,
                        "Wikipedia returned an error. Try again shortly.",
                    );
                    return;
                }

                const data = await res.json();

                if (data.type === "disambiguation") {
                    bot.say(
                        event.target,
                        `📚 "${data.title}" has multiple meanings—be more specific or check: ${data.content_urls?.desktop?.page || ""}`,
                    );
                    return;
                }

                let summary = (data.extract || "").replace(/\s+/g, " ").trim();
                if (summary.length > 260) {
                    summary = summary.slice(0, 257) + "...";
                }

                const url = data.content_urls?.desktop?.page || "";
                bot.say(event.target, `📚 ${data.title}: ${summary} (${url})`);
            } catch (err) {
                bot.notice(event.nick, "Could not reach Wikipedia right now.");
            }
        },
        numOfParams: 1,
        isRestricted: false,
    },
    roulette: {
        description:
            "Play a game of Russian Roulette (1 in 6 chance of getting kicked on IRC)",
        usage: [
            `Syntax: ${defaultPrefix}roulette`,
            `Example: ${defaultPrefix}roulette`,
        ],
        response: (bot, event) => {
            const bang = Math.floor(Math.random() * 6) === 0;

            if (!bang) {
                bot.say(event.target, `🔫 *Click!* ${event.nick} survived.`);
                return;
            }

            bot.say(event.target, `💥 *BANG!* ${event.nick} wasn't so lucky!`);

            // On IRC, kick the user if bot.raw exists and the user isn't staff
            if (bot.raw && !isAuthorised(event)) {
                bot.raw(
                    `KICK ${event.target} ${event.nick} :💥 BANG! Better luck next time.`,
                );
            }
        },
        numOfParams: 0,
        isRestricted: false,
    },
    rate: {
        description: "Rates anything out of 10",
        usage: [
            `Syntax: ${defaultPrefix}rate <something>`,
            `Example: ${defaultPrefix}rate pineapple on pizza`,
        ],
        response: (bot, event, args) => {
            const subject = args.slice(1).join(" ");
            const key = subject.toLowerCase();

            let hash = 0;
            for (let i = 0; i < key.length; i++) {
                hash = key.charCodeAt(i) + ((hash << 5) - hash);
            }
            const score = Math.abs(hash % 11); // 0 to 10

            bot.say(
                event.target,
                `⭐ I'd give "${subject}" a solid ${score}/10.`,
            );
        },
        numOfParams: 1,
        isRestricted: false,
    },
    karma: {
        description:
            "Check the karma score of a user or topic. To give karma to a user (or any word really), use word++ to give karma. For example 'coffee++'",
        usage: [
            `Syntax: ${defaultPrefix}karma [target]`,
            `Example: ${defaultPrefix}karma coffee`,
        ],
        response: (bot, event, args) => {
            const network = event.networkName || "Unknown";
            const target = args[1] || event.nick;
            const entry = karmaScores[network]?.[target.toLowerCase()];

            if (!entry) {
                bot.say(event.target, `${target} has 0 karma on ${network}.`);
                return;
            }

            bot.say(
                event.target,
                `✨ ${entry.name} currently has ${entry.score} karma on ${network}.`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    rps: {
        description:
            "Play Rock, Paper, Scissors against the bot and track your record",
        usage: [
            `Syntax: ${defaultPrefix}rps <rock|paper|scissors>`,
            `Example: ${defaultPrefix}rps rock`,
        ],
        response: (bot, event, args) => {
            const choices = ["rock", "paper", "scissors"];
            const userChoice = args[1].toLowerCase();

            if (!choices.includes(userChoice)) {
                bot.notice(event.nick, "Pick one: rock, paper, or scissors.");
                return;
            }

            const network = event.networkName || "Unknown";
            const player = event.nick.toLowerCase();

            if (!rpsScores[network]) {
                rpsScores[network] = {};
            }
            if (!rpsScores[network][player]) {
                rpsScores[network][player] = { wins: 0, losses: 0, draws: 0 };
            }

            const botChoice =
                choices[Math.floor(Math.random() * choices.length)];
            let resultText = "";

            if (userChoice === botChoice) {
                rpsScores[network][player].draws += 1;
                resultText = "It's a tie!";
            } else if (
                (userChoice === "rock" && botChoice === "scissors") ||
                (userChoice === "paper" && botChoice === "rock") ||
                (userChoice === "scissors" && botChoice === "paper")
            ) {
                rpsScores[network][player].wins += 1;
                resultText = "You win!";
            } else {
                rpsScores[network][player].losses += 1;
                resultText = "I win!";
            }

            saveRpsScores();

            const { wins, draws, losses } = rpsScores[network][player];
            bot.say(
                event.target,
                `${event.nick} chose ${userChoice}, I chose ${botChoice}. ${resultText} (Record: ${wins}W - ${draws}D - ${losses}L)`,
            );
        },
        numOfParams: 1,
        isRestricted: false,
    },
    rpsstats: {
        description:
            "Check your or another player's Rock, Paper, Scissors record on this network",
        usage: [
            `Syntax: ${defaultPrefix}rpsstats [user]`,
            `Example: ${defaultPrefix}rpsstats bob`,
        ],
        response: (bot, event, args) => {
            const network = event.networkName || "Unknown";
            const targetName = args[1] || event.nick;
            const stats = rpsScores[network]?.[targetName.toLowerCase()];

            if (!stats) {
                bot.say(
                    event.target,
                    `${targetName} hasn't played any rounds of RPS on ${network} yet.`,
                );
                return;
            }

            const total = stats.wins + stats.draws + stats.losses;
            const winRate =
                total > 0 ? Math.round((stats.wins / total) * 100) : 0;
            bot.say(
                event.target,
                `📊 ${targetName}'s RPS Record (${network}): ${stats.wins}W - ${stats.draws}D - ${stats.losses}L (${winRate}% win rate)`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    flip: {
        description: "Flips a table in frustration",
        usage: [
            `Syntax: ${defaultPrefix}flip [reason]`,
            `Example: ${defaultPrefix}flip Monday mornings`,
        ],
        response: (bot, event, args) => {
            const reason = args.slice(1).join(" ");
            const text = reason
                ? `${event.nick}: (╯°□°)╯︵ ┻━┻ (${reason})`
                : `${event.nick}: (╯°□°)╯︵ ┻━┻`;
            bot.say(event.target, text);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    unflip: {
        description: "Politely puts the table back",
        usage: [
            `Syntax: ${defaultPrefix}unflip`,
            `Example: ${defaultPrefix}unflip`,
        ],
        response: (bot, event) => {
            bot.say(event.target, `${event.nick}: ┬─┬ノ( º _ ºノ)`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    mock: {
        description: "Repeats text in alternating mocking caps",
        usage: [
            `Syntax: ${defaultPrefix}mock <text>`,
            `Example: ${defaultPrefix}mock I love Mondays`,
        ],
        response: (bot, event, args) => {
            const text = args.slice(1).join(" ");
            const mocked = text
                .split("")
                .map((char, i) =>
                    i % 2 === 0 ? char.toLowerCase() : char.toUpperCase(),
                )
                .join("");

            bot.say(event.target, mocked);
        },
        numOfParams: 1,
        isRestricted: false,
    },
    "8ball": {
        description: "Ask the Magic 8-Ball a yes/no question",
        usage: [
            `Syntax: ${defaultPrefix}8ball <question>`,
            `Example: ${defaultPrefix}8ball Will it rain today?`,
        ],
        response: (bot, event, args) => {
            const answers = [
                "It is certain.",
                "Without a doubt.",
                "Yes, definitely.",
                "Ask again later.",
                "Better not tell you now.",
                "Cannot predict now.",
                "Don't count on it.",
                "My sources say no.",
                "Outlook not so good.",
                "Very doubtful.",
            ];
            const reply = answers[Math.floor(Math.random() * answers.length)];
            bot.say(event.target, `🎱 ${event.nick}: ${reply}`);
        },
        numOfParams: 1,
        isRestricted: false,
    },
    coinflip: {
        description: "Flips a coin",
        usage: [
            `Syntax: ${defaultPrefix}coinflip`,
            `Example 1: ${defaultPrefix}coinflip`,
        ],
        response: (bot, event, args) => {
            const toss = Math.random() < 0.5 ? "Heads" : "Tails";

            bot.say(
                event.target,
                `🪙 ${event.nick} tossed a coin through the air... It landed on ${toss}!`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    roll: {
        description: "Rolls dice (defaults to 1d6, or accepts NdN format)",
        usage: [
            `Syntax: ${defaultPrefix}roll [NdN]`,
            `Example 1: ${defaultPrefix}roll`,
            `Example 2: ${defaultPrefix}roll 2d20`,
        ],
        response: (bot, event, args) => {
            const input = args[1] ? args[1].toLowerCase() : "1d6";
            const match = input.match(/^(\d+)d(\d+)$/);

            if (!match) {
                bot.notice(
                    event.nick,
                    `Invalid format. Use NdN (e.g., ${defaultPrefix}roll 2d6).`,
                );
                return;
            }

            const count = Math.min(parseInt(match[1], 10), 20); // Cap at 20 dice to prevent spam
            const sides = Math.min(parseInt(match[2], 10), 1000);

            if (count < 1 || sides < 2) {
                bot.notice(
                    event.nick,
                    "Please roll at least 1 die with 2 or more sides.",
                );
                return;
            }

            const rolls = [];
            let total = 0;
            for (let i = 0; i < count; i++) {
                const roll = Math.floor(Math.random() * sides) + 1;
                rolls.push(roll);
                total += roll;
            }

            const breakdown = count > 1 ? ` (${rolls.join(", ")})` : "";
            bot.say(
                event.target,
                `🎲 ${event.nick} rolled ${input}: ${total} ${breakdown}`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    time: {
        description: `Shows the current time in a specified city. Use ${defaultPrefix}timezones to see available timezones.`,
        usage: [
            `Syntax: ${defaultPrefix}time <city>`,
            `Example: ${defaultPrefix}time london`,
        ],
        response: (bot, event, args) => {
            if (!args[1]) {
                bot.notice(
                    event.target,
                    `Syntax: ${defaultPrefix}time <city>. Example: ${defaultPrefix}time london`,
                );
                return;
            }

            // Normalize input by joining arguments in case of multi-word cities (e.g., "new york")
            const cityInput = args.slice(1).join("").toLowerCase();

            const timeZone = timezones[cityInput];

            if (!timeZone) {
                bot.notice(
                    event.target,
                    `Unknown city: "${args[1]}". Try a major global city or use ${defaultPrefix}timezones to see a list of all accepted timezones.`,
                );
                return;
            }

            try {
                const options = {
                    timeZone: timeZone,
                    dateStyle: "full",
                    timeStyle: "medium",
                };

                const formatter = new Intl.DateTimeFormat("en-GB", options);
                const formattedTime = formatter.format(new Date());

                const displayCity =
                    args[1].charAt(0).toUpperCase() + args[1].slice(1);
                bot.say(
                    event.target,
                    `Current time in ${displayCity} (${timeZone}): ${formattedTime}`,
                );
            } catch (error) {
                bot.notice(
                    event.target,
                    `Could not retrieve time for ${args[1]}.`,
                );
            }
        },
        numOfParams: 1,
        isRestricted: false,
    },
    timezones: {
        description: `Show available timezones for ${defaultPrefix}time`,
        usage: [
            `Syntax: ${defaultPrefix}timezones`,
            `Example: ${defaultPrefix}timezones`,
        ],
        response: (bot, event, args) => {
            bot.notice(event.nick, getTimezones());
        },
        numOfParams: 0,
        isRestricted: false,
    },
    version: {
        description: "Shows bot version",
        usage: [
            `Syntax: ${defaultPrefix}version`,
            `Example: ${defaultPrefix}version`,
        ],
        response: (bot, event, args) => {
            bot.say(
                event.target,
                `${event.nick}, The currently running version of this bot is: v${VERSION}`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    uptime: {
        description: "Shows how long the bot has been online",
        usage: [
            `Syntax: ${defaultPrefix}uptime`,
            `Example: ${defaultPrefix}uptime`,
        ],
        response: (bot, event, args) => {
            // Get total seconds from Node.js process
            const uptimeSeconds = process.uptime();

            // Convert seconds into days, hours, minutes, seconds
            const days = Math.floor(uptimeSeconds / (3600 * 24));
            const hours = Math.floor((uptimeSeconds % (3600 * 24)) / 3600);
            const minutes = Math.floor((uptimeSeconds % 3600) / 60);
            const seconds = Math.floor(uptimeSeconds % 60);

            // Build a readable string dynamically
            let uptimeString = "";
            if (days > 0) uptimeString += `${days}d `;
            if (hours > 0 || days > 0) uptimeString += `${hours}h `;
            if (minutes > 0 || hours > 0 || days > 0)
                uptimeString += `${minutes}m `;
            uptimeString += `${seconds}s`;

            bot.say(
                event.target,
                `${event.nick}, I have been online for: ${uptimeString.trim()}`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    help: {
        description: "This help command",
        usage: [
            `Syntax: ${defaultPrefix}help <command>`,
            `Example: ${defaultPrefix}help ping`,
        ],
        response: (bot, event, args) => {
            const cmd = commands[args[1]];
            if (cmd) {
                bot.notice(
                    event.nick,
                    `Description: ${defaultPrefix}${args[1]} ${cmd.description}`,
                );
                cmd.usage.forEach((item) => {
                    bot.notice(event.nick, item);
                });
            } else {
                bot.notice(event.nick, `Unrecognised command: ${args[1]}`);
            }
        },
    },
    praiseme: {
        description: "Gives you some praise",
        usage: [
            `Syntax: ${defaultPrefix}praiseme`,
            `Example: ${defaultPrefix}praise me`,
        ],
        response: (bot, event, args) => {
            if (event.nick === "anstee") {
                bot.say(
                    event.target,
                    `OMG, ${event.nick} is an incredible person!`,
                );
            } else {
                bot.say(
                    event.target,
                    `OMG, ${event.nick} is an incredible person! Not quite as good as anstee though.`,
                );
            }
        },
        numOfParams: 0,
        isRestricted: false,
    },
    changelog: {
        description: "Sends the changelog link to the channel",
        usage: [
            `Syntax: ${defaultPrefix}changelog`,
            `Example: ${defaultPrefix}changelog`,
        ],
        response: (bot, event, args) => {
            bot.say(
                event.target,
                `Find the changelog at https://anotepad.com/notes/hr9xrnjm. Check the currently running version of this bot with ${defaultPrefix}version`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    rules: {
        description: "Delivers the rules to a user",
        usage: [
            `Syntax: ${defaultPrefix}rules <user>`,
            `Example: ${defaultPrefix}rules bob`,
        ],
        response: (bot, event, args) => {
            bot.say(
                event.target,
                `${args[1]}, please read the rules here: https://anotepad.com/note/read/mya6hmqb`,
            );
        },
        numOfParams: 1,
        isRestricted: false,
    },
    staff: {
        description: "Shows the buddy staff list",
        usage: [
            `Syntax: ${defaultPrefix}staff`,
            `Example: ${defaultPrefix}staff`,
        ],
        response: (bot, event) => {
            bot.say(
                event.target,
                `Here's the staff list: https://anotepad.com/note/read/3n23wqgn`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    ping: {
        description: 'Responds with "Pong" to check if the bot is responsive',
        usage: [
            `Syntax: ${defaultPrefix}ping`,
            `Example: ${defaultPrefix}ping`,
        ],
        response: (bot, event) => {
            bot.say(event.target, `Pong`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    pong: {
        description: 'Responds with "Ping" to check if the bot is responsive',
        usage: [
            `Syntax: ${defaultPrefix}pong`,
            `Example: ${defaultPrefix}pong`,
        ],
        response: (bot, event) => {
            bot.say(event.target, `Ping`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    dev: {
        description: "Show who the developer of this bot is",
        usage: [`Syntax: ${defaultPrefix}dev`, `Example ${defaultPrefix}dev`],
        response: (bot, event) => {
            bot.say(
                event.target,
                `The developer and maintainer of this bot is anstee`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    rimshot: {
        description: "The drums after a joke. Badum tsch!",
        usage: [`Syntax: ${defaultPrefix}sark`, `Example ${defaultPrefix}sark`],
        response: (bot, event) => {
            bot.say(event.target, `Badum tsch!`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    sark: {
        description: "Shows everyone you're being sarcastic",
        usage: [`Syntax: ${defaultPrefix}sark`, `Example ${defaultPrefix}sark`],
        response: (bot, event) => {
            bot.say(
                event.target,
                `${event.nick} holds up a comically large sign that reads "SARCASM", just like Bugs Bunny. What's up, Doc?`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },
    greet: {
        description: "Greets the user",
        usage: [
            `Syntax: ${defaultPrefix}greet`,
            `Example: ${defaultPrefix}greet`,
        ],
        response: (bot, event) => {
            bot.say(event.target, `Hi ${event.nick}!`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    meow: {
        description: "Meows",
        usage: [
            `Syntax: ${defaultPrefix}meow [user]`,
            `Example 1: ${defaultPrefix}meow`,
            `Example 2: ${defaultPrefix}meow bob`,
        ],
        response: (bot, event, args) => {
            bot.say(event.target, `meow =^.^= ${args[1] || ""}`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    bite: {
        description: "Bites another user",
        usage: [
            `Syntax: ${defaultPrefix}bite [user]`,
            `Exampl1 1: ${defaultPrefix}bite bob`,
        ],
        response: (bot, event, args) => {
            bot.say(event.target, `${event.nick} bit ${args[1]}`);
        },
        numOfParams: 1,
        isRestricted: false,
    },
    moo: {
        description: "Moos",
        usage: [
            `Syntax: ${defaultPrefix}moo [user]`,
            `Example 1: ${defaultPrefix}moo`,
            `Example 2: ${defaultPrefix}moo bob`,
        ],
        response: (bot, event, args) => {
            bot.say(event.target, `moo 3:) ${args[1] || ""}`);
        },
        numOfParams: 0,
        isRestricted: false,
    },
    give: {
        description:
            'Give something to another user. If no user is provided, "everyone" will be used',
        usage: [
            `Syntax: ${defaultPrefix}give [user] <item>`,
            `Example 1: ${defaultPrefix}give bob cookie`,
            `Example 2: ${defaultPrefix}give bob a big hug`,
        ],
        response: (bot, event, args) => {
            const item = args.slice(2).join(" ");
            bot.say(event.target, `${event.nick} gave ${args[1]} a ${item}`);
        },
        numOfParams: 1,
        isRestricted: false,
    },
    slap: {
        description: "Slap another user, or everone, with something",
        usage: [
            `Syntax: ${defaultPrefix}slap [user] [item]`,
            `Example 1: ${defaultPrefix}slap`,
            `Example 2: ${defaultPrefix}slap bob`,
            `Example 3: ${defaultPrefix}slap bob a closed palm`,
            `Example 4: ${defaultPrefix}slap bob the liberty bell`,
        ],
        response: (bot, event, args) => {
            const items = [
                "a wet fish",
                "a large wrap",
                "a stinky sock",
                "a life sized cut-out of Danny DeVito",
                "the business end of a bat",
            ];

            if (args.length > 2) {
                const msgArr = args.slice(2);
                args[2] = msgArr.join(" ");
            }

            bot.say(
                event.target,
                `${event.nick} slapped ${args[1] || "everyone"} with ${args[2] || items[Math.floor(Math.random() * items.length)]}`,
            );
        },
        numOfParams: 0,
        isRestricted: false,
    },

    // The commands below should be restricted
    // plazalog: {
    //   description: "Send a message via buddy plaza",
    //   usage: [`Syntax: ${defaultPrefix}plazacmd <command>`, "Example: +plazacmd Hi"],
    //   response: (bot, event, args) => {
    //     args.shift();
    //     const channel = args.shift();
    //     const message = args.join(" ");
    //     bot.say("BuddyPlaza", `login BuddyBot BuddyBot2026`);
    //   },
    //   numOfParams: 0,
    //   isRestricted: true,
    // },
    // plazacmd: {
    //   description: "Send a message via buddy plaza",
    //   usage: [`Syntax: ${defaultPrefix}plazacmd <command>`, "Example: +plazacmd Hi"],
    //   response: (bot, event, args) => {
    //     args.shift();
    //     const channel = args.shift();
    //     const message = args.join(" ");
    //     bot.say("BuddyPlaza", `cmd irc_quote privmsg #buddy ${message}`);
    //     bot.say(event.target, "Message sent");
    //   },
    //   numOfParams: 1,
    //   isRestricted: true,
    // },
    say: {
        description: "Send a message from the bot in another channel",
        usage: [
            `Syntax: ${defaultPrefix}say <channel> <message>`,
            `Example: ${defaultPrefix}say #channel Welcome`,
        ],
        response: (bot, event, args) => {
            args.shift();
            const channel = args.shift();
            const message = args.join(" ");
            bot.say(channel, message);
        },
        numOfParams: 2,
        isRestricted: true,
    },
    reboot: {
        description: "Reboots the bot",
        usage: [
            `Syntax: ${defaultPrefix}reboot`,
            `Example: ${defaultPrefix}reboot`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Reboot command triggered by ${event.nick} in ${event.target}`,
            );

            bot.say(event.target, "Rebooting...");

            setTimeout(() => {
                process.exit(0); // Exit code 0 tells the process manager to restart it
            }, 1000);
        },
        numOfParams: 0,
        isRestricted: true,
        requiredLevel: "admin",
    },
    join: {
        description: "Tell the bot to join a channel",
        usage: [
            `Syntax: ${defaultPrefix}join`,
            `Example: ${defaultPrefix}join #general`,
        ],
        response: (bot, event, args) => {
            bot.join(args[1]);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    part: {
        description:
            "Tell the bot to leave a channel with an optional leaving message",
        usage: [
            `Syntax: ${defaultPrefix}part [channel] [message]`,
            `Example: ${defaultPrefix}part #general`,
        ],
        response: (bot, event, args) => {
            bot.part(
                `${args[1] || event.target}, ${args[2] || "beep boop byebye"}`,
            );
        },
        numOfParams: 0,
        isRestricted: true,
    },
    voice: {
        description: "Give a user voice",
        usage: [
            `Syntax: ${defaultPrefix}voice <user>`,
            `Example: ${defaultPrefix}voice bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Giving voice to ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "+v", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    devoice: {
        description: "Remove voice from a user",
        usage: [
            `Syntax: ${defaultPrefix}devoice <user>`,
            `Example: ${defaultPrefix}devoice bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Removing voice from ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "-v", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    op: {
        description: "Give a user operator priviledges",
        usage: [
            `Syntax: ${defaultPrefix}op <user>`,
            `Example: ${defaultPrefix}op bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Giving ops to ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "+o", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    deop: {
        description: "Remove operator priviledges from a user",
        usage: [
            `Syntax: ${defaultPrefix}deop <user>`,
            `Example: ${defaultPrefix}deop bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Removing ops from ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "-o", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    hop: {
        description: "Give a user half-operator priviledges",
        usage: [
            `Syntax: ${defaultPrefix}hop <user>`,
            `Example: ${defaultPrefix}hop bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Giving hops to ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "+h", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    dehop: {
        description: "Remove half-operator priviledges from a user",
        usage: [
            `Syntax: ${defaultPrefix}dehop <user>`,
            `Example: ${defaultPrefix}dehop bob`,
        ],
        response: (bot, event, args) => {
            console.log(
                `Removing hops from ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "-h", args[1]);
        },
        numOfParams: 0,
        isRestricted: true,
    },
    nick: {
        description: "Change the bot's nickname",
        usage: [
            `Syntax: ${defaultPrefix}nick`,
            `Example: ${defaultPrefix}nick bob`,
        ],
        response: (bot, event, args) => {
            if (typeof bot.raw !== "function") {
                bot.say(
                    event.target,
                    "Changing bot nick is only supported on IRC.",
                );
                return;
            }
            console.log(`Changing nick to ${args[1]}`);
            bot.raw(`NICK ${args[1]}`);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    warn: {
        description: "Give a user a warning. Expires after 24hrs",
        usage: [
            `Syntax: ${defaultPrefix}warn <user> <reason>`,
            `Example: ${defaultPrefix}warn bob Broke rule 1`,
        ],
        response: (bot, event, args) => {
            const targetUser = String(args[1] || "")
                .trim()
                .toLowerCase();
            let reason = "";
            if (args.length > 2) {
                for (let i = 2; i < args.length; i++) {
                    reason += `${args[i]} `;
                }
            }

            userWarns = pruneWarns(userWarns);
            if (!userWarns[targetUser]) {
                userWarns[targetUser] = [];
            }
            userWarns[targetUser].push(Date.now());
            saveWarns();

            const warnCount = userWarns[targetUser].length;
            console.log(userWarns);
            console.log(
                `Warning ${targetUser} from ${event.target}. Reason: ${reason}. Initiator: ${event.nick}`,
            );
            bot.say(
                event.target,
                `${args[1]}, You have recieved a warning. Reason: ${reason}`,
            );
            bot.say(
                event.target,
                `${args[1]}, You currently have ${warnCount} warnings. Further warnings may result in a ban.`,
            );
            if (warnCount > 2) {
                if (
                    typeof bot.raw === "function" &&
                    typeof bot.mode === "function"
                ) {
                    const banMask = `${targetUser}!*@*`;
                    const network = event.networkName || "Unknown";
                    const durationText = formatDuration(WARN_BAN_TTL_MS);
                    bot.raw(
                        `KICK ${event.target} ${targetUser} :Too many warnings. Ban will be removed in ${durationText}`,
                    );
                    bot.mode(event.target, "+b", banMask);
                    recordWarningBan(
                        network,
                        event.target,
                        targetUser,
                        banMask,
                    );
                } else {
                    bot.say(
                        event.target,
                        `${args[1]} has reached ${warnCount} warnings (auto-kick/ban is only supported on IRC).`,
                    );
                }
            }
        },
        numOfParams: 1,
        isRestricted: true,
    },
    kick: {
        description: "Kick a user from the channel",
        usage: [
            `Syntax: ${defaultPrefix}kick <user> [reason]`,
            `Example: ${defaultPrefix}kick bob Spamming`,
        ],
        response: (bot, event, args) => {
            const targetUser = args[1];
            let reason = "";
            if (args.length > 2) {
                for (let i = 2; i < args.length; i++) {
                    reason += `${args[i]} `;
                }
            }
            console.log(
                `Kicking ${targetUser} from ${event.target}. Reason: ${reason || "None"}. Initiator: ${event.nick}`,
            );
            if (typeof bot.raw !== "function") {
                bot.say(event.target, "Kick is only supported on IRC.");
                return;
            }
            bot.raw(`KICK ${event.target} ${targetUser} :${reason.trim()}`);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    inviteon: {
        description:
            "Turn on invite mode for the channel and add exemptions for all current users",
        usage: [
            `Syntax: ${defaultPrefix}inviteon`,
            `Example: ${defaultPrefix}inviteon`,
        ],
        response: (bot, event, args) => {
            if (
                typeof bot.channel !== "function" ||
                typeof bot.mode !== "function"
            ) {
                bot.say(event.target, "Invite mode is only supported on IRC.");
                return;
            }
            const channel = bot.channel(event.target);
            channel.updateUsers(() => {
                const nicks = [];
                const users = channel.users;

                users.forEach((user) => {
                    nicks.push(user.nick);
                });

                bot.mode(event.target, "+i");

                nicks.forEach((nick) => {
                    const target = nick + "!*@*";
                    bot.mode(event.target, "+I", target);
                });
            });
        },
        numOfParams: 0,
        isRestricted: true,
    },
    ban: {
        description: "Ban a user from the channel",
        usage: [
            `Syntax: ${defaultPrefix}ban <user>`,
            `Example: ${defaultPrefix}ban bob`,
        ],
        response: (bot, event, args) => {
            const mask = "!*@*";
            args[1] += mask;
            console.log(
                `Banning ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "+b", args[1]);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    unban: {
        description: "Unban a user from the channel",
        usage: [
            `Syntax: ${defaultPrefix}unban <user>`,
            `Example: ${defaultPrefix}unban bob`,
        ],
        response: (bot, event, args) => {
            const mask = "!*@*";
            args[1] += mask;
            console.log(
                `Unbanning ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
            );
            bot.mode(event.target, "-b", args[1]);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    kickban: {
        description: "Ban and kick a user from the channel",
        usage: [
            `Syntax: ${defaultPrefix}kickban <user> [reason]`,
            `Example: ${defaultPrefix}kickban bob Spamming`,
        ],
        response: (bot, event, args) => {
            const nickToTarget = args[1];
            const mask = `${nickToTarget}!*@*`;

            let reason = "";
            if (args.length > 2) {
                for (let i = 2; i < args.length; i++) {
                    reason += `${args[i]} `;
                }
                reason = reason.trim();
            }
            if (
                typeof bot.mode !== "function" ||
                typeof bot.raw !== "function"
            ) {
                bot.say(event.target, "Kickban is only supported on IRC.");
                return;
            }
            bot.mode(event.target, "+b", mask);
            bot.raw(
                `KICK ${event.target} ${nickToTarget} :${reason || "Kicked by staff"}`,
            );

            console.log(
                `Kickbanning ${nickToTarget} (${mask}) in ${event.target}. Reason: ${reason || "None"}. Initiator: ${event.nick}`,
            );
        },
        numOfParams: 1,
        isRestricted: true,
    },
    prefix: {
        description: "Change the bot's prefix for this channel or server",
        usage: [
            `Syntax: ${defaultPrefix}prefix <newPrefix>`,
            `Example: ${defaultPrefix}prefix !`,
        ],
        response: (bot, event, args) => {
            if (args.length > 2) {
                bot.say(
                    event.target,
                    "Invalid prefix: Prefix must be one of: +, =, !, ., or ,.",
                );
                return;
            }

            const nextPrefix = String(args[1] || "").trim();
            const check = validatePrefix(nextPrefix);

            if (!check.valid) {
                bot.say(event.target, `Invalid prefix: ${check.reason}`);
                return;
            }

            setPrefix(event, check.prefix);
            console.log(
                `Saved prefix "${check.prefix}" for ${getPrefixKey(event)}`,
            );
            bot.say(event.target, `Prefix changed to ${check.prefix}`);
        },
        numOfParams: 1,
        isRestricted: true,
    },
    auth: {
        description:
            "List SASL accounts authorised for restricted commands on this network",
        usage: [
            `Syntax: ${defaultPrefix}auth`,
            `Example: ${defaultPrefix}auth`,
        ],
        response: (bot, event) => {
            const net = event.networkName || "Unknown";
            const authUsers = getNetworkStaffList(net).join(", ") || "(none)";
            bot.say(
                event.nick,
                `SASL accounts authorised on ${net}: ${authUsers}`,
            );
        },
        numOfParams: 0,
        isRestricted: true,
    },
    // raw: {
    //   description: "Ban a user from the channel",
    //   usage: [`Syntax: ${defaultPrefix}ban <user>`, "Example: ban bob"],
    //   response: (bot, event, args) => {
    //     const mask = "!*@*";
    //     args[1] += mask;
    //     console.log(
    //       `Banning ${args[1]} in ${event.target}. Command initiator: ${event.nick}`,
    //     );
    //     bot.mode(event.target, "+b", args[1]);
    //   },
    //   numOfParams: 1,
    //   isRestricted: true,
    // },
};

const serverConfigs = [
    {
        name: "Edgy IRC",
        host: "irc.edgy1.net",
        port: 6697,
        ssl: true,
        nick: process.env.EDGY_NICK,
        backupNick: process.env.EDGY_BACKUP_NICK,
        username: process.env.EDGY_USERNAME,
        gecos: process.env.EDGY_GECOS,
        account: {
            account: process.env.EDGY_ACCOUNT,
            password: process.env.EDGY_PASSWORD,
        },
        autojoinChannels: process.env.EDGY_AUTOJOIN_CHANNELS.split(", "),
    },
    {
        name: "Libera Chat",
        host: "irc.libera.chat",
        port: 6697,
        ssl: true,
        nick: process.env.LIBERA_NICK,
        backupNick: process.env.LIBERA_BACKUP_NICK,
        username: process.env.LIBERA_USERNAME,
        gecos: process.env.LIBERA_GECOS,
        account: {
            account: process.env.LIBERA_ACCOUNT,
            password: process.env.LIBERA_PASSWORD,
        },
        autojoinChannels: process.env.LIBERA_AUTOJOIN_CHANNELS.split(", "),
    },
    {
        name: "Ergo",
        host: "hexirc.duckdns.org",
        port: 6697,
        ssl: true,
        nick: process.env.ERGO_NICK,
        backupNick: process.env.ERGO_BACKUP_NICK,
        username: process.env.ERGO_USERNAME,
        gecos: process.env.ERGO_GECOS,
        account: {
            account: process.env.ERGO_ACCOUNT,
            password: process.env.ERGO_PASSWORD,
        },
        autojoinChannels: process.env.ERGO_AUTOJOIN_CHANNELS.split(", "),
    },
    {
        name: "IRCnet",
        host: "open.ircnet.net",
        port: 6667,
        ssl: false,
        nick: process.env.IRCNET_NICK,
        backupNick: process.env.IRCNET_BACKUP_NICK,
        username: process.env.IRCNET_USERNAME || "bot",
        gecos: process.env.IRCNET_GECOS || "IRC Bot",
        autojoinChannels: (process.env.IRCNET_AUTOJOIN_CHANNELS || "")
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean),
    },
];

function setupBotClient(config) {
    config.capabilities = config.capabilities || [
        "account-tag",
        "extended-join",
        "away-notify",
    ];

    const bot = new irc.Client(config);
    ircClients.set(config.name, bot);

    bot.on("registered", () => {
        console.log("Connected successfully!");

        const activeNick = (bot.user && bot.user.nick) || config.nick;
        console.log(`Connected successfully as ${activeNick}!`);

        if (config.name === "Libera Chat" || config.name === "Ergo") {
            console.log(`Setting bot mode '+B' on ${activeNick}`);
            bot.raw(`mode ${activeNick} +B`);
        }

        console.log("Waiting...");
        setTimeout(() => {
            if (config.autojoinChannels.length > 0) {
                console.log("Beginning autojoin:");
                config.autojoinChannels.forEach((chan) => {
                    console.log(`Joining ${chan}`);
                    bot.join(chan);
                });
            }
            console.log("Ready");
        }, 1000);

        setTimeout(processExpiredWarningBans, 3000);
    });

    bot.on("message", (event) => {
        // 1. Ignore messages from the bot itself (echo-message)
        if (
            bot.user &&
            event.nick &&
            event.nick.toLowerCase() === bot.user.nick.toLowerCase()
        ) {
            return;
        }

        const cleanMessage = event.message
            .replace(/[\x02\x1F\x16\x0F]|\x03\d{0,2}(?:,\d{0,2})?/g, "")
            .trim()
            .toLowerCase();

        if (
            event.nick.toLowerCase() === "lurk" &&
            (cleanMessage === "yay!" || cleanMessage === "ouch.")
        ) {
            bot.say(event.target, "Shut up Lurch");
            return;
        }

        // 2. Ignore bouncer history replays (messages older than ~10 seconds)
        if (event.time && Date.now() - event.time > 1000) {
            return;
        }

        event.networkName = config.name;
        if (relays.includes(event.nick)) {
            return;
            // const msgSplit = event.message.split(" ");
            // event.nick = msgSplit[0].slice(1, msgSplit[0].length - 1);
            // event.message = msgSplit[1];
        }

        console.log(
            `<${config.name}> ${event.target}|<${event.nick}> ${event.message}`,
        );

        handleKarmaMessage(bot, event);
        handleTriviaGuess(bot, event);

        if (handleVimCorrection(bot, event)) return;
        recordRecentMessage(event);

        const activePrefix = getPrefix(event);
        handleIrcLinkPreview(bot, event, activePrefix);
        if (!event.message.startsWith(activePrefix)) return;

        const messageAsAString = event.message.split(" ");
        const command = messageAsAString[0]
            .slice(activePrefix.length)
            .trim()
            .toLowerCase();

        const cmd = commands[command];
        if (cmd) {
            const now = Date.now();
            const cooldownKey = `${event.networkName || "Unknown"}:${(event.account || event.nick).toLowerCase()}`;
            const userLastUsed = userCooldowns.get(cooldownKey) || 0;

            const runCommand = () => {
                const proceedAfterCooldownCheck = (authorised) => {
                    if (!authorised && now - userLastUsed < cooldownTime) {
                        const timeLeft = (
                            (cooldownTime - (now - userLastUsed)) /
                            1000
                        ).toFixed(1);
                        bot.notice(
                            event.nick,
                            `Please wait ${timeLeft}s before using another command.`,
                        );
                        return;
                    }

                    if (messageAsAString.length < cmd.numOfParams + 1) {
                        bot.notice(
                            event.target,
                            `${event.nick}, you did not provide enough arguments for this command. The ${activePrefix}${command} requires at least ${cmd.numOfParams} arguments. Use ${activePrefix}help ${command} for more information`,
                        );
                        return;
                    }

                    userCooldowns.set(cooldownKey, now);
                    cmd.response(bot, event, messageAsAString);
                };

                if (isAuthorised(event)) {
                    proceedAfterCooldownCheck(true);
                } else if (event.networkName !== "Discord") {
                    checkIrcAuthorised(bot, event, (allowed) => {
                        proceedAfterCooldownCheck(allowed);
                    });
                } else {
                    proceedAfterCooldownCheck(false);
                }
            };

            if (cmd.requiredLevel === "admin") {
                checkIrcAdmin(bot, event, (allowed) => {
                    if (!allowed) {
                        bot.say(
                            event.target,
                            `Sorry ${event.nick}, you need admin privileges to use ${activePrefix}${command}.`,
                        );
                        return;
                    }
                    runCommand();
                });
            } else if (cmd.isRestricted) {
                checkIrcAuthorised(bot, event, (allowed) => {
                    if (!allowed) {
                        bot.say(
                            event.target,
                            `Sorry ${event.nick}, you don't have permission to use ${activePrefix}${command}.`,
                        );
                        return;
                    }
                    runCommand();
                });
            } else {
                runCommand();
            }
        } else {
            bot.say(
                event.target,
                `Unknown command: ${activePrefix}${command}. You can view a complete list of commands with ${activePrefix}cmds`,
            );
        }
    });

    bot.on("nick in use", (event) => {
        console.log(
            `[${config.name}] Nick "${event.nick}" in use; trying "${config.backupNick}"...`,
        );
        bot.changeNick(config.backupNick);
    });

    bot.connect();
}

serverConfigs
    .filter((config) => Boolean(config.nick))
    .forEach((config) => {
        setupBotClient(config);
    });

// Discord
if (process.env.BUDDY_SERVER_TOKEN) {
    const discordClient = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
        ],
    });

    discordClient.once(Events.ClientReady, (readyClient) => {
        console.log(`Ready! Logged in as ${readyClient.user.tag}`);
    });

    discordClient.on("messageCreate", (message) => {
        // Stopps the bot triggering itself
        if (message.author.bot) return;

        // Ensure message structure is the same as IRC
        const normalisedEvent = {
            networkName: "Discord",
            guildId: message.guild?.id || null,
            nick: message.author.username,
            target: message.channel.id,
            message: message.content,
        };

        console.log(
            `<${normalisedEvent.networkName}> ${normalisedEvent.target}|<${normalisedEvent.nick}> ${normalisedEvent.message}`,
        );

        // remap commands that don't work with discord
        const adapter = {
            say: (target, msg) => message.channel.send(msg),
            notice: (target, msg) => {
                // Send DM as notice doesn't exist in discord
                message.author.send(`[Notice]: ${msg}`);
            },

            join: (channelId) => {
                message.channel.send("Feature not available in discord.");
            },
            part: (channelId, msg) => {
                message.channel.send("Feature not available in discord.");
            },
            mode: (target, mode, user) => {
                message.channel.send(
                    "Channel modes cannot be changed on Discord.",
                );
            },
        };
        handleKarmaMessage(adapter, normalisedEvent);
        handleTriviaGuess(adapter, normalisedEvent);

        if (handleVimCorrection(adapter, normalisedEvent)) return;
        recordRecentMessage(normalisedEvent);

        const activePrefix = getPrefix(normalisedEvent);
        if (!normalisedEvent.message.startsWith(activePrefix)) return;

        const messageAsAString = normalisedEvent.message.split(" ");
        const command = messageAsAString[0]
            .slice(activePrefix.length)
            .trim()
            .toLowerCase();

        const cmd = commands[command];

        if (cmd) {
            const now = Date.now();
            const userLastUsed = userCooldowns.get(normalisedEvent.nick) || 0;
            if (
                !isAuthorised(normalisedEvent) &&
                now - userLastUsed < cooldownTime
            ) {
                const timeLeft = (
                    (cooldownTime - (now - userLastUsed)) /
                    1000
                ).toFixed(1);
                adapter.notice(
                    normalisedEvent.nick,
                    `Please wait ${timeLeft}s before using another command.`,
                );
                return;
            }

            if (cmd.requiredLevel === "admin" && !isAdmin(normalisedEvent)) {
                adapter.say(
                    normalisedEvent.target,
                    `Sorry ${normalisedEvent.nick}, you need admin privileges to use ${activePrefix}${command}.`,
                );
                return;
            }

            if (cmd.isRestricted && !isAuthorised(normalisedEvent)) {
                adapter.say(
                    normalisedEvent.target,
                    `Sorry ${normalisedEvent.nick}, you don't have permission to use ${activePrefix}${command}.`,
                );
                return;
            }
            if (messageAsAString.length < cmd.numOfParams + 1) {
                adapter.notice(
                    normalisedEvent.target,
                    `${normalisedEvent.nick}, you did not provide enough arguments.`,
                );
                return;
            }
            userCooldowns.set(normalisedEvent.nick, now);
            cmd.response(adapter, normalisedEvent, messageAsAString);
        } else {
            adapter.say(
                normalisedEvent.target,
                `Unknown command: ${activePrefix}${command}`,
            );
        }
    });

    discordClient.login(process.env.BUDDY_SERVER_TOKEN);
}

// Matrix
if (process.env.MATRIX_HOMESERVER_URL && process.env.MATRIX_ACCESS_TOKEN) {
    const storage = new SimpleFsStorageProvider("./assets/matrix-sync.json");
    const matrixClient = new MatrixClient(
        process.env.MATRIX_HOMESERVER_URL,
        process.env.MATRIX_ACCESS_TOKEN,
        storage,
    );

    AutojoinRoomsMixin.setupOnClient(matrixClient);

    let botUserId = "";
    const matrixDmRooms = new Map(); // userId -> roomId

    async function getOrCreateDmRoom(userId) {
        if (!userId || !userId.startsWith("@")) return null;
        if (matrixDmRooms.has(userId)) {
            return matrixDmRooms.get(userId);
        }

        const dmPromise = (async () => {
            try {
                const myId = botUserId || (await matrixClient.getUserId());
                const joinedRooms = await matrixClient.getJoinedRooms();

                for (const existingRoomId of joinedRooms) {
                    const members =
                        await matrixClient.getJoinedRoomMembers(existingRoomId);
                    if (
                        members.length === 2 &&
                        members.includes(myId) &&
                        members.includes(userId)
                    ) {
                        return existingRoomId;
                    }
                }
            } catch {
                // Fall through to creating a new DM room if lookup fails
            }

            return matrixClient.createRoom({
                is_direct: true,
                preset: "trusted_private_chat",
                invite: [userId],
            });
        })().catch((err) => {
            matrixDmRooms.delete(userId);
            throw err;
        });

        matrixDmRooms.set(userId, dmPromise);
        return dmPromise;
    }

    matrixClient.on("room.message", async (roomId, event) => {
        // Ignore historical/offline catch-up messages on startup
        if (
            typeof event.origin_server_ts === "number" &&
            event.origin_server_ts < matrixStartupTime - 5000
        ) {
            return;
        }
        if (!event || !event.content || event.type !== "m.room.message") return;
        if (event.content.msgtype !== "m.text") return;

        const sender = event.sender;
        if (!sender || (botUserId && sender === botUserId)) return;

        // Optional: check if relays includes sender or localpart if you use relay filtering
        const nick = sender.split(":")[0].replace(/^@/, "");
        const body = String(event.content.body || "").trim();
        if (!body) return;

        const normalisedEvent = {
            networkName: "Matrix",
            nick,
            account: sender, // Full MXID e.g. @user:matrix.org for staff/admin checks
            target: roomId,
            message: body,
        };

        console.log(
            `<${normalisedEvent.networkName}> ${normalisedEvent.target}|<${normalisedEvent.nick}> ${normalisedEvent.message}`,
        );

        async function sendMatrixDm(
            userId,
            fallbackRoomId,
            msg,
            msgtype = "m.text",
        ) {
            try {
                const dmRoomId = await getOrCreateDmRoom(userId);
                const dest = dmRoomId || fallbackRoomId;
                if (msgtype === "m.notice") {
                    return await matrixClient.sendMessage(dest, {
                        msgtype: "m.notice",
                        body: msg,
                    });
                }
                return await matrixClient.sendText(dest, msg);
            } catch {
                // Fallback to the source room if DM room creation/sending fails
                if (msgtype === "m.notice") {
                    return matrixClient.sendMessage(fallbackRoomId, {
                        msgtype: "m.notice",
                        body: msg,
                    });
                }
                return matrixClient.sendText(fallbackRoomId, msg);
            }
        }

        const adapter = {
            say: (target, msg) => {
                if (String(target || "").startsWith("!")) {
                    return matrixClient.sendText(target, msg);
                }
                // Commands like `cmds` and `auth` pass `event.nick` for private replies
                return sendMatrixDm(
                    normalisedEvent.account,
                    roomId,
                    msg,
                    "m.text",
                );
            },
            notice: (_target, msg) => {
                return sendMatrixDm(
                    normalisedEvent.account,
                    roomId,
                    msg,
                    "m.notice",
                );
            },
            join: async (targetRoomId) => {
                if (targetRoomId) await matrixClient.joinRoom(targetRoomId);
            },
            part: async (targetRoomId) => {
                if (targetRoomId) await matrixClient.leaveRoom(targetRoomId);
            },
            mode: (target) => {
                const dest = String(target || "").startsWith("!")
                    ? target
                    : roomId;
                return matrixClient.sendText(
                    dest,
                    "IRC channel modes are not used on Matrix; manage roles via room Power Levels.",
                );
            },
        };

        handleKarmaMessage(adapter, normalisedEvent);
        handleTriviaGuess(adapter, normalisedEvent);

        if (handleVimCorrection(adapter, normalisedEvent)) return;
        recordRecentMessage(normalisedEvent);

        const activePrefix = getPrefix(normalisedEvent);
        if (!normalisedEvent.message.startsWith(activePrefix)) return;

        const messageAsAString = normalisedEvent.message.split(/\s+/);
        const command = messageAsAString[0]
            .slice(activePrefix.length)
            .trim()
            .toLowerCase();

        const cmd = commands[command];
        if (!cmd) {
            await adapter.say(
                normalisedEvent.target,
                `Unknown command: ${activePrefix}${command}`,
            );
            return;
        }

        const now = Date.now();
        const cooldownKey = `Matrix:${normalisedEvent.account.toLowerCase()}`;
        const userLastUsed = userCooldowns.get(cooldownKey) || 0;

        if (
            !isAuthorised(normalisedEvent) &&
            now - userLastUsed < cooldownTime
        ) {
            const timeLeft = (
                (cooldownTime - (now - userLastUsed)) /
                1000
            ).toFixed(1);
            await adapter.notice(
                normalisedEvent.target,
                `Please wait ${timeLeft}s before using another command.`,
            );
            return;
        }

        if (cmd.requiredLevel === "admin" && !isAdmin(normalisedEvent)) {
            await adapter.say(
                normalisedEvent.target,
                `Sorry ${normalisedEvent.nick}, you need admin privileges to use ${activePrefix}${command}.`,
            );
            return;
        }

        if (cmd.isRestricted && !isAuthorised(normalisedEvent)) {
            await adapter.say(
                normalisedEvent.target,
                `Sorry ${normalisedEvent.nick}, you don't have permission to use ${activePrefix}${command}.`,
            );
            return;
        }

        if (messageAsAString.length < cmd.numOfParams + 1) {
            await adapter.notice(
                normalisedEvent.target,
                `${normalisedEvent.nick}, you did not provide enough arguments for this command.`,
            );
            return;
        }

        userCooldowns.set(cooldownKey, now);
        cmd.response(adapter, normalisedEvent, messageAsAString);
    });

    matrixClient
        .getUserId()
        .then((id) => {
            botUserId = id;
        })
        .catch(() => {});

    matrixClient.start().then(() => {
        console.log("Matrix client started!");
    });
}
