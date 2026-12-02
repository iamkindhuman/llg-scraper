
const express = require("express");
const WebSocket = require("ws");
const https = require("https");
const zlib = require("zlib");

const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    next();
});

let connected = false;
let ws = null;

let latestData = {
    xau: null,
    xag: null,
    eur: null,
    gbp: null,
    jpy: null,
    usdmyr: null,
    timestamp: null
};

let cachedUsdMyr = null;
let lastUsdMyrFetch = 0;
let usdMyrFetchInProgress = false;

let msgoldParams = null;
let msgoldCookie = "";
let lastMsgoldRefresh = 0;

let reconnectTimer = null;

const MSGOLD_REFRESH_INTERVAL = 300000;
const USDMYR_FETCH_INTERVAL = 3000;
const WS_RECONNECT_INTERVAL = 5000;

const MSGOLD_HOME = "https://msgold.com.my/";
const MSGOLD_AJAX = "https://msgold.com.my/adminxsettings/__ajax2.php";


// ==========================================
// HTTPS REQUEST WITH COMPRESSION SUPPORT
// ==========================================

function httpsGet(url, options = {}) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            ...options,
            timeout: options.timeout || 15000,
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
                "Accept-Encoding": "br, gzip, deflate",
                ...options.headers
            }
        }, (res) => {

            const chunks = [];

            res.on("data", chunk => {
                chunks.push(chunk);
            });

            res.on("end", () => {

                const buffer = Buffer.concat(chunks);
                const encoding = (res.headers["content-encoding"] || "").toLowerCase();

                const finish = (error, result) => {
                    if (error) {
                        reject(error);
                        return;
                    }

                    resolve({
                        status: res.statusCode,
                        data: result.toString("utf8"),
                        headers: res.headers
                    });
                };

                if (encoding === "br") {
                    zlib.brotliDecompress(buffer, finish);
                } else if (encoding === "gzip") {
                    zlib.gunzip(buffer, finish);
                } else if (encoding === "deflate") {
                    zlib.inflate(buffer, finish);
                } else {
                    finish(null, buffer);
                }
            });

            res.on("error", reject);
        });

        req.on("error", reject);

        req.on("timeout", () => {
            req.destroy(new Error("Request timeout"));
        });
    });
}


// ==========================================
// UPDATE MS GOLD SESSION COOKIES
// ==========================================

function updateMsgoldCookies(headers) {
    const cookies = headers["set-cookie"] || [];

    if (cookies.length > 0) {
        msgoldCookie = cookies
            .map(cookie => cookie.split(";")[0])
            .join("; ");
    }
}


// ==========================================
// EXTRACT MS GOLD AJAX PREFIX AND HASH
// ==========================================

async function extractPrefix() {
    try {
        console.log("Fetching MS Gold homepage...");

        const response = await httpsGet(MSGOLD_HOME, {
            timeout: 15000,
            headers: {
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
                "Cache-Control": "no-cache",
                "Referer": MSGOLD_HOME
            }
        });

        if (response.status !== 200) {
            throw new Error(`Homepage returned HTTP ${response.status}`);
        }

        updateMsgoldCookies(response.headers);

        const html = response.data;

        const patterns = [
            /ajax\(\s*["']refg4["']\s*,\s*["'](\d+)_["']\s*\+\s*s\s*\+\s*["']_([a-f0-9]{32})["']/i,
            /["'](\d+)_["']\s*\+\s*s\s*\+\s*["']_([a-f0-9]{32})["']/i
        ];

        let match = null;

        for (const pattern of patterns) {
            match = html.match(pattern);

            if (match) {
                break;
            }
        }

        if (!match) {
            throw new Error(
                "Could not extract MS Gold AJAX prefix and hash from homepage"
            );
        }

        const params = {
            prefix: match[1],
            hash: match[2]
        };

        console.log("MS Gold prefix:", params.prefix);
        console.log("MS Gold hash:", params.hash);
        console.log("Session cookie received:", !!msgoldCookie);

        return params;

    } catch (error) {
        console.error("MS Gold extraction error:", error.message);
        return null;
    }
}


// ==========================================
// GENERATE FRESH AJAX URL
// ==========================================

function generateAjaxUrl(prefix, hash) {
    const timestamp = Math.floor(Date.now() / 1000);
    const seed = Math.random();

    const q = `${prefix}_${timestamp}_${hash}`;

    const params = new URLSearchParams({
        fn: "refg4",
        m: "eval",
        f: "",
        q,
        seed: String(seed)
    });

    return `${MSGOLD_AJAX}?${params.toString()}`;
}


// ==========================================
// REFRESH MS GOLD PARAMETERS
// ==========================================

async function refreshMsgoldSession() {
    const params = await extractPrefix();

    if (!params) {
        return false;
    }

    msgoldParams = params;
    lastMsgoldRefresh = Date.now();

    return true;
}


// ==========================================
// FETCH USD/MYR FROM MS GOLD
// ==========================================

async function fetchUsdMyr() {

    if (usdMyrFetchInProgress) {
        return cachedUsdMyr;
    }

    usdMyrFetchInProgress = true;

    try {
        console.log("Fetching MS Gold USD/MYR...");

        const now = Date.now();

        if (
            !msgoldParams ||
            now - lastMsgoldRefresh >= MSGOLD_REFRESH_INTERVAL
        ) {
            console.log("Refreshing MS Gold parameters...");

            const refreshed = await refreshMsgoldSession();

            if (!refreshed) {
                console.log("Unable to refresh MS Gold parameters");
                return cachedUsdMyr;
            }
        }

        for (let attempt = 0; attempt < 2; attempt++) {

            const ajaxUrl = generateAjaxUrl(
                msgoldParams.prefix,
                msgoldParams.hash
            );

            const headers = {
                "Accept": "*/*",
                "X-Requested-With": "XMLHttpRequest",
                "Referer": MSGOLD_HOME,
                "Cache-Control": "no-cache"
            };

            if (msgoldCookie) {
                headers["Cookie"] = msgoldCookie;
            }

            const response = await httpsGet(ajaxUrl, {
                timeout: 15000,
                headers
            });

            if (response.status !== 200) {
                throw new Error(`AJAX returned HTTP ${response.status}`);
            }

            updateMsgoldCookies(response.headers);

            const data = response.data;

            const match = data.match(
                /updprc\s*\(\s*['"]spn2['"]\s*,\s*['"]([\d,]+\.?\d*)['"]\s*\)/i
            );

            if (match) {
                const rate = parseFloat(match[1].replace(/,/g, ""));

                if (Number.isFinite(rate) && rate > 0) {

                    if (cachedUsdMyr !== rate) {
                        console.log(
                            "USD/MYR updated:",
                            cachedUsdMyr,
                            "->",
                            rate
                        );
                    }

                    cachedUsdMyr = rate;
                    lastUsdMyrFetch = Date.now();
                    latestData.usdmyr = rate;

                    return rate;
                }
            }

            console.log(
                "USD/MYR not found. Response preview:",
                data.substring(0, 300)
            );

            if (attempt === 0) {
                console.log("Refreshing parameters and retrying...");

                const refreshed = await refreshMsgoldSession();

                if (!refreshed) {
                    break;
                }
            }
        }

        console.log("Returning last cached USD/MYR:", cachedUsdMyr);

        return cachedUsdMyr;

    } catch (error) {
        console.error("MS Gold USD/MYR error:", error.message);
        return cachedUsdMyr;

    } finally {
        usdMyrFetchInProgress = false;
    }
}


// ==========================================
// WF GOLD WEBSOCKET CONNECTION
// ==========================================

function connect() {

    if (
        ws &&
        (
            ws.readyState === WebSocket.OPEN ||
            ws.readyState === WebSocket.CONNECTING
        )
    ) {
        return ws;
    }

    console.log("Connecting to WF Gold...");

    const socket = new WebSocket(
        "wss://quote.wfgold.com:8082/socket.io/?token=applepieapplepieapplepieapplepie&EIO=3&transport=websocket",
        {
            rejectUnauthorized: false,
            maxPayload: 1024 * 100
        }
    );

    ws = socket;

    socket.on("open", () => {

        connected = true;

        console.log("Connected to WF Gold");

        setTimeout(() => {
            if (socket.readyState === WebSocket.OPEN) {
                socket.send("40/bquote");
            }
        }, 500);
    });


    socket.on("message", (data) => {

        const msg = data.toString();

        if (msg === "2") {
            if (socket.readyState === WebSocket.OPEN) {
                socket.send("3");
            }

            return;
        }

        if (!msg.startsWith("42/bquote,")) {
            return;
        }

        try {

            const packet = JSON.parse(
                msg.substring("42/bquote,".length)
            );

            if (packet[0] !== "quote.realtime") {
                return;
            }

            const products = packet[1]?.products;

            if (!products) {
                return;
            }

            const timestamp = new Date().toISOString();

            if (products["XAU="]) {
                latestData.xau = {
                    buy: products["XAU="].buy,
                    sell: products["XAU="].sell,
                    high: products["XAU="].dayhigh,
                    low: products["XAU="].daylow
                };
            }

            if (products["XAG="]) {
                latestData.xag = {
                    buy: products["XAG="].buy,
                    sell: products["XAG="].sell
                };
            }

            if (products["EUR="]) {
                latestData.eur = {
                    buy: products["EUR="].buy,
                    sell: products["EUR="].sell
                };
            }

            if (products["GBP="]) {
                latestData.gbp = {
                    buy: products["GBP="].buy,
                    sell: products["GBP="].sell
                };
            }

            if (products["JPY="]) {
                latestData.jpy = {
                    buy: products["JPY="].buy,
                    sell: products["JPY="].sell
                };
            }

            latestData.timestamp = timestamp;

            if (products["XAU="]) {
                console.log(
                    `XAU: $${latestData.xau?.buy || "--"} | USD/MYR: ${latestData.usdmyr || "--"}`
                );
            }

        } catch (error) {
            console.error("WF Gold message parsing error:", error.message);
        }
    });


    socket.on("close", () => {

        if (ws === socket) {
            connected = false;
        }

        console.log("WF Gold disconnected.");

        if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;

                if (!ws || ws.readyState === WebSocket.CLOSED) {
                    connect();
                }
            }, WS_RECONNECT_INTERVAL);
        }
    });


    socket.on("error", (error) => {
        console.error("WF Gold WebSocket error:", error.message);
    });

    return socket;
}


// ==========================================
// API ENDPOINTS
// ==========================================

app.get("/", (req, res) => {
    res.json({
        connected,
        lastUpdate: latestData.timestamp,
        xau: latestData.xau,
        usdmyr: latestData.usdmyr
    });
});


app.get("/buy", (req, res) => {
    res.send(String(latestData.xau?.buy || ""));
});


app.get("/sell", (req, res) => {
    res.send(String(latestData.xau?.sell || ""));
});


app.get("/all", (req, res) => {
    res.json(latestData);
});


app.get("/usdmyr", (req, res) => {
    res.json({
        rate: latestData.usdmyr,
        cached: cachedUsdMyr,
        lastFetch: lastUsdMyrFetch
            ? new Date(lastUsdMyrFetch).toISOString()
            : null
    });
});


app.get("/health", (req, res) => {

    const quoteAge = latestData.timestamp
        ? Date.now() - new Date(latestData.timestamp).getTime()
        : null;

    res.json({
        status: connected ? "ok" : "disconnected",
        websocket_connected: connected,
        quote_age_seconds: quoteAge === null
            ? null
            : Math.floor(quoteAge / 1000),
        uptime: process.uptime(),
        memory: process.memoryUsage().heapUsed / 1024 / 1024,
        usdmyr: latestData.usdmyr,
        usdmyr_cached: cachedUsdMyr,
        last_usdmyr_fetch: lastUsdMyrFetch
            ? new Date(lastUsdMyrFetch).toISOString()
            : "never"
    });
});


// ==========================================
// START EXPRESS SERVER
// ==========================================

const server = app.listen(PORT, "0.0.0.0", () => {

    console.log(`Server running on port ${PORT}`);
    console.log("Host: 0.0.0.0");

    console.log(
        `Memory usage: ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)} MB`
    );

    connect();

    fetchUsdMyr();

    setInterval(() => {
        fetchUsdMyr();
    }, USDMYR_FETCH_INTERVAL);
});


// ==========================================
// SERVER ERROR HANDLING
// ==========================================

server.on("error", (error) => {
    console.error("Express server error:", error.message);
});


// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

function shutdown() {

    console.log("Shutting down...");

    connected = false;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (ws) {
        ws.terminate();
        ws = null;
    }

    server.close(() => {
        process.exit(0);
    });

    setTimeout(() => {
        process.exit(1);
    }, 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
