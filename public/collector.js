/* Snag browser log collector — dependency-free, no build step.
 *
 * Usage (auto-init):
 *   <script src="https://snag.example/collector.js"
 *           data-snag-endpoint="https://snag.example/api/ingest/<token>"
 *           data-snag-source="browser"></script>
 * Or with the token in an Authorization header (keeps it out of proxy logs):
 *   <script src="https://snag.example/collector.js"
 *           data-snag-endpoint="https://snag.example/api/ingest"
 *           data-snag-token="<token>"
 *           data-snag-source="browser"></script>
 * Or manually: SnagLogs.init({ endpoint, token, source, ... });
 *
 * The collector never sends request/response bodies or request headers, strips
 * URL query strings by default, and never stores the token in localStorage.
 */
(function (global) {
  "use strict";

  if (global.SnagLogs && global.SnagLogs.__snag) return;

  var STORAGE_KEY = "snag_logs_queue_v1";
  var LEVELS = ["error", "warn", "info", "debug"];
  var SOURCES = ["browser", "server", "network", "custom"];

  var defaults = {
    source: "browser",
    batchIntervalMs: 5000,
    maxBatch: 50,
    maxBuffer: 300,
    maxStored: 150,
    includeQuery: false,
    captureConsole: true,
    captureErrors: true,
    captureFetch: true,
    captureXhr: true,
  };

  var config = null;
  var queue = [];
  var initialized = false;
  var wrappingInstalled = false;
  var fetchingInstalled = false;
  var xhrInstalled = false;
  var flushing = false;
  var flushTimer = null;
  var retryTimer = null;
  var retryDelay = 2000;
  var originalFetch = typeof global.fetch === "function" ? global.fetch.bind(global) : null;
  var originalSendBeacon =
    global.navigator && typeof global.navigator.sendBeacon === "function"
      ? global.navigator.sendBeacon.bind(global.navigator)
      : null;

  function now() {
    try {
      if (global.performance && typeof global.performance.now === "function") {
        return global.performance.now();
      }
    } catch (e) {}
    return Date.now();
  }

  function normalizeLevel(level) {
    var value = String(level == null ? "info" : level).toLowerCase();
    if (value === "warning") return "warn";
    if (value === "fatal" || value === "critical" || value === "err") return "error";
    if (value === "trace" || value === "verbose") return "debug";
    return LEVELS.indexOf(value) >= 0 ? value : "info";
  }

  function normalizeSource(source) {
    var value = String(source == null ? "browser" : source).toLowerCase();
    return SOURCES.indexOf(value) >= 0 ? value : "custom";
  }

  function formatValue(value) {
    try {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.name + ": " + value.message;
      if (
        value === null ||
        value === undefined ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        return String(value);
      }
      return JSON.stringify(value);
    } catch (e) {
      try {
        return Object.prototype.toString.call(value);
      } catch (e2) {
        return "[unprintable]";
      }
    }
  }

  function sanitizeUrl(input, includeQuery) {
    var raw = "";
    try {
      raw = typeof input === "string" ? input : input && input.url ? input.url : String(input);
      var base =
        global.location && global.location.href ? global.location.href : "http://localhost/";
      var parsed = new URL(raw, base);
      if (includeQuery && parsed.search) {
        return parsed.origin + parsed.pathname + parsed.search;
      }
      return parsed.origin + parsed.pathname;
    } catch (e) {
      return String(raw).split("?")[0].split("#")[0].slice(0, 500);
    }
  }

  function isOwnUrl(raw) {
    try {
      var value = String(raw == null ? "" : raw);
      if (!value) return false;
      if (value.indexOf("/api/ingest") !== -1) return true;
      if (!config || !config.endpoint) return false;
      var endpoint = String(config.endpoint);
      if (value.indexOf(endpoint) === 0) return true;
      try {
        var base =
          global.location && global.location.href ? global.location.href : "http://localhost/";
        var target = new URL(value, base);
        var own = new URL(endpoint, base);
        return (
          target.origin === own.origin &&
          target.pathname.indexOf(own.pathname.replace(/\/+$/, "")) === 0
        );
      } catch (e2) {
        return false;
      }
    } catch (e) {
      return false;
    }
  }

  function isOwnRequest(input) {
    try {
      var raw = typeof input === "string" ? input : input && input.url ? input.url : "";
      return isOwnUrl(raw);
    } catch (e) {
      return false;
    }
  }

  function saveQueue() {
    if (!config) return;
    try {
      if (!global.localStorage) return;
      var stored = queue.slice(-config.maxStored);
      if (stored.length === 0) {
        global.localStorage.removeItem(STORAGE_KEY);
      } else {
        global.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
      }
    } catch (e) {
      // storage may be unavailable or full; keep the in-memory queue
    }
  }

  function loadQueue() {
    try {
      if (!global.localStorage) return;
      var raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (var i = 0; i < parsed.length; i++) {
        var item = parsed[i];
        if (!item || typeof item !== "object") continue;
        if (typeof item.message !== "string" || typeof item.ts !== "string") continue;
        queue.push({
          ts: item.ts,
          level: normalizeLevel(item.level),
          source: normalizeSource(item.source),
          message: item.message,
          attrs: item.attrs && typeof item.attrs === "object" ? item.attrs : undefined,
        });
      }
      if (queue.length > config.maxBuffer) {
        queue.splice(0, queue.length - config.maxBuffer);
      }
    } catch (e) {
      // ignore corrupt storage
    }
  }

  function pushEvent(level, message, attrs, source) {
    if (!initialized || !config) return;
    var event = {
      ts: new Date().toISOString(),
      level: normalizeLevel(level),
      source: normalizeSource(source || config.source),
      message: String(message == null ? "" : message).slice(0, 4000),
    };
    if (attrs && typeof attrs === "object") event.attrs = attrs;
    queue.push(event);
    if (queue.length > config.maxBuffer) {
      queue.splice(0, queue.length - config.maxBuffer);
    }
    saveQueue();
    if (queue.length >= config.maxBatch && !flushing && !retryTimer) {
      flush(false);
    }
  }

  function buildHeaders() {
    var headers = {
      "Content-Type": "application/x-ndjson",
      "X-Snag-Source": config.source,
    };
    if (config.token) headers.Authorization = "Bearer " + config.token;
    return headers;
  }

  function sendBatch(batch, beacon) {
    var body =
      batch
        .map(function (event) {
          return JSON.stringify(event);
        })
        .join("\n") + "\n";

    if (beacon && !config.token && originalSendBeacon) {
      try {
        var blob = new Blob([body], { type: "application/x-ndjson" });
        return Promise.resolve(Boolean(originalSendBeacon(config.endpoint, blob)));
      } catch (e) {
        // fall through to fetch
      }
    }
    if (!originalFetch) return Promise.resolve(false);
    try {
      var options = {
        method: "POST",
        headers: buildHeaders(),
        body: body,
        keepalive: Boolean(beacon),
      };
      if (config.credentials === "include") options.credentials = "include";
      return originalFetch(config.endpoint, options)
        .then(function (response) {
          return Boolean(response && response.ok);
        })
        .catch(function () {
          return false;
        });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function scheduleRetry() {
    if (retryTimer || !initialized) return;
    var delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, 60000);
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (queue.length > 0) flush(false);
    }, delay);
  }

  function flush(beacon) {
    if (!initialized || flushing || queue.length === 0) return Promise.resolve();
    flushing = true;
    var batch = queue.slice(0, config.maxBatch);
    return sendBatch(batch, beacon).then(
      function (ok) {
        flushing = false;
        if (ok) {
          queue.splice(0, batch.length);
          saveQueue();
          retryDelay = 2000;
          if (queue.length >= config.maxBatch && !beacon) return flush(false);
        } else {
          scheduleRetry();
        }
      },
      function () {
        flushing = false;
        scheduleRetry();
      },
    );
  }

  function installConsole() {
    if (!global.console) return;
    var methods = ["error", "warn", "info", "log", "debug"];
    for (var i = 0; i < methods.length; i++) {
      (function (method) {
        var original = global.console[method];
        if (typeof original !== "function") return;
        var level =
          method === "error"
            ? "error"
            : method === "warn"
              ? "warn"
              : method === "debug"
                ? "debug"
                : "info";
        global.console[method] = function () {
          try {
            if (initialized && config && config.captureConsole) {
              var args = Array.prototype.slice.call(arguments);
              var formatted = [];
              for (var j = 0; j < args.length; j++) formatted.push(formatValue(args[j]));
              pushEvent(level, formatted.join(" "), null, config.source);
            }
          } catch (e) {
            // never break page logging
          }
          return original.apply(this, arguments);
        };
      })(methods[i]);
    }
  }

  function installErrorHandlers() {
    if (!global.addEventListener) return;
    global.addEventListener("error", function (event) {
      try {
        if (!initialized || !config || !config.captureErrors) return;
        var message = event && event.message ? String(event.message) : "Script error";
        var attrs = {};
        if (event && event.filename) attrs.url = sanitizeUrl(event.filename, false);
        if (event && event.lineno) attrs.line = event.lineno;
        if (event && event.colno) attrs.col = event.colno;
        pushEvent("error", message, attrs, config.source);
      } catch (e) {}
    });
    global.addEventListener("unhandledrejection", function (event) {
      try {
        if (!initialized || !config || !config.captureErrors) return;
        var reason = event ? event.reason : undefined;
        var text =
          reason instanceof Error ? reason.name + ": " + reason.message : formatValue(reason);
        pushEvent("error", "Unhandled rejection: " + text, null, config.source);
      } catch (e) {}
    });
  }

  function installFetch() {
    if (fetchingInstalled || !originalFetch) return;
    fetchingInstalled = true;
    global.fetch = function (input, init) {
      if (!initialized || !config || !config.captureFetch || isOwnRequest(input)) {
        return originalFetch.apply(global, arguments);
      }
      var started = now();
      var method = init && init.method ? init.method : input && input.method ? input.method : "GET";
      var url = sanitizeUrl(input, Boolean(config.includeQuery));
      var promise;
      try {
        promise = originalFetch.apply(global, arguments);
      } catch (error) {
        try {
          pushEvent(
            "error",
            "fetch " + method + " " + url + " failed",
            {
              kind: "fetch",
              method: String(method).toUpperCase(),
              url: url,
              durationMs: Math.round(now() - started),
              error: formatValue(error).slice(0, 300),
            },
            "network",
          );
        } catch (e) {}
        throw error;
      }
      try {
        promise.then(
          function (response) {
            try {
              var status = response ? response.status : 0;
              var ok = Boolean(response && response.ok);
              pushEvent(
                ok ? "info" : "error",
                "fetch " + method + " " + url + " -> " + status,
                {
                  kind: "fetch",
                  method: String(method).toUpperCase(),
                  url: url,
                  status: status,
                  ok: ok,
                  durationMs: Math.round(now() - started),
                },
                "network",
              );
            } catch (e) {}
          },
          function (error) {
            try {
              pushEvent(
                "error",
                "fetch " + method + " " + url + " failed",
                {
                  kind: "fetch",
                  method: String(method).toUpperCase(),
                  url: url,
                  durationMs: Math.round(now() - started),
                  error: formatValue(error).slice(0, 300),
                },
                "network",
              );
            } catch (e) {}
          },
        );
      } catch (e) {}
      return promise;
    };
  }

  function installXhr() {
    if (xhrInstalled || !global.XMLHttpRequest || !global.XMLHttpRequest.prototype) return;
    xhrInstalled = true;
    var proto = global.XMLHttpRequest.prototype;
    var originalOpen = proto.open;
    var originalSend = proto.send;
    proto.open = function (method, url) {
      try {
        this.__snagMeta = {
          method: String(method == null ? "GET" : method).toUpperCase(),
          url: sanitizeUrl(url, Boolean(config && config.includeQuery)),
          own: isOwnUrl(url),
        };
      } catch (e) {}
      return originalOpen.apply(this, arguments);
    };
    proto.send = function () {
      try {
        var meta = this.__snagMeta;
        if (
          initialized &&
          config &&
          config.captureXhr &&
          meta &&
          !meta.own &&
          typeof this.addEventListener === "function"
        ) {
          var started = now();
          var xhr = this;
          xhr.addEventListener("loadend", function () {
            try {
              var status = xhr.status || 0;
              pushEvent(
                status >= 400 || status === 0 ? "error" : "info",
                "xhr " + meta.method + " " + meta.url + " -> " + status,
                {
                  kind: "xhr",
                  method: meta.method,
                  url: meta.url,
                  status: status,
                  durationMs: Math.round(now() - started),
                },
                "network",
              );
            } catch (e) {}
          });
        }
      } catch (e) {}
      return originalSend.apply(this, arguments);
    };
  }

  function init(options) {
    if (initialized) return api;
    options = options || {};
    var endpoint = options.endpoint || "/api/ingest";
    config = {
      endpoint: String(endpoint),
      token: options.token ? String(options.token) : "",
      source: normalizeSource(options.source || defaults.source),
      batchIntervalMs: Number(options.batchIntervalMs) || defaults.batchIntervalMs,
      maxBatch: Math.max(1, Number(options.maxBatch) || defaults.maxBatch),
      maxBuffer: Math.max(1, Number(options.maxBuffer) || defaults.maxBuffer),
      maxStored: Math.max(
        0,
        Number(options.maxStored) >= 0 ? Number(options.maxStored) : defaults.maxStored,
      ),
      includeQuery: Boolean(options.includeQuery),
      captureConsole: options.captureConsole !== false,
      captureErrors: options.captureErrors !== false,
      captureFetch: options.captureFetch !== false,
      captureXhr: options.captureXhr !== false,
      credentials: options.credentials === "include" ? "include" : "",
    };
    if (config.maxStored === 0) config.maxStored = defaults.maxStored;
    loadQueue();
    initialized = true;
    if (config.captureConsole && !wrappingInstalled) {
      wrappingInstalled = true;
      installConsole();
    }
    if (config.captureErrors) installErrorHandlers();
    if (config.captureFetch) installFetch();
    if (config.captureXhr) installXhr();
    if (!flushTimer) {
      flushTimer = setInterval(function () {
        flush(false);
      }, config.batchIntervalMs);
    }
    if (global.addEventListener) {
      global.addEventListener("online", function () {
        flush(false);
      });
      global.addEventListener("pagehide", function () {
        flush(true);
      });
      global.addEventListener("beforeunload", function () {
        flush(true);
      });
    }
    if (global.document && typeof global.document.addEventListener === "function") {
      global.document.addEventListener("visibilitychange", function () {
        if (global.document.visibilityState === "hidden") flush(true);
      });
    }
    return api;
  }

  var api = {
    init: init,
    log: function (level, message, attrs, source) {
      pushEvent(level, message, attrs, source);
      return api;
    },
    error: function (message, attrs) {
      pushEvent("error", message, attrs, config ? config.source : "browser");
      return api;
    },
    warn: function (message, attrs) {
      pushEvent("warn", message, attrs, config ? config.source : "browser");
      return api;
    },
    info: function (message, attrs) {
      pushEvent("info", message, attrs, config ? config.source : "browser");
      return api;
    },
    debug: function (message, attrs) {
      pushEvent("debug", message, attrs, config ? config.source : "browser");
      return api;
    },
    flush: function () {
      return flush(false);
    },
    queueSize: function () {
      return queue.length;
    },
    getConfig: function () {
      return config
        ? { endpoint: config.endpoint, source: config.source, initialized: initialized }
        : null;
    },
  };
  api.__snag = true;
  global.SnagLogs = api;

  // Auto-initialize from the script tag's data-* attributes when present.
  try {
    var current = global.document && global.document.currentScript;
    if (!current && global.document && global.document.getElementsByTagName) {
      var scripts = global.document.getElementsByTagName("script");
      current = scripts && scripts.length ? scripts[scripts.length - 1] : null;
    }
    if (
      current &&
      typeof current.getAttribute === "function" &&
      (current.getAttribute("data-snag-endpoint") || current.getAttribute("data-snag-token"))
    ) {
      init({
        endpoint: current.getAttribute("data-snag-endpoint") || "/api/ingest",
        token: current.getAttribute("data-snag-token") || "",
        source: current.getAttribute("data-snag-source") || "browser",
        batchIntervalMs:
          Number(current.getAttribute("data-snag-batch-ms")) || defaults.batchIntervalMs,
        maxBuffer: Number(current.getAttribute("data-snag-max-buffer")) || defaults.maxBuffer,
      });
    }
  } catch (e) {}
})(typeof window !== "undefined" ? window : this);
