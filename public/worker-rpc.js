// Dopame worker 不支持把 MessagePort transfer 给 worker。
// 这里把 AFFiNE nbstore 的 MessagePort RPC 桥接成普通 worker 消息：
//   main: Worker.postMessage 里的 MessagePort 留在主线程，worker 收到占位 id；
//   worker: 占位 id 变成假 port，postMessage 走 self.postMessage 回到主线程。
(function () {
  if (self.__acdeWorkerPortBridge) return
  self.__acdeWorkerPortBridge = true
  try {
    self.postMessage({ __acdeShim: true, idb: typeof indexedDB, onconnect: "onconnect" in self, add: typeof self.addEventListener, ws: typeof WebSocket, fetch: typeof fetch, bc: typeof BroadcastChannel, origin: (self.location && self.location.origin) || "" })
  } catch (error) {
    // ignore
  }

  var fakePorts = new Map()
  var pendingFetch = new Map()
  var fetchSeq = 0

  function headersObject(headers) {
    var out = {}
    if (!headers) return out
    try {
      if (typeof headers.forEach === "function") {
        headers.forEach(function (value, key) { out[key] = value })
      } else if (Array.isArray(headers)) {
        headers.forEach(function (pair) { out[pair[0]] = pair[1] })
      } else {
        Object.keys(headers).forEach(function (key) { out[key] = headers[key] })
      }
    } catch (error) {
      // ignore
    }
    return out
  }

  function base64ToBytes(text) {
    var binary = atob(text)
    var bytes = new Uint8Array(binary.length)
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  }

  function deliverFetch(message) {
    var pending = pendingFetch.get(message.__acdeFetchResult)
    if (!pending) return
    pendingFetch.delete(message.__acdeFetchResult)
    if (message.error) {
      pending.reject(new Error(message.error))
      return
    }
    var headerMap = {}
    ;(message.headers || []).forEach(function (pair) { headerMap[String(pair[0]).toLowerCase()] = String(pair[1]) })
    var bytes = message.binary ? base64ToBytes(message.body || "") : null
    var textBody = message.binary ? new TextDecoder().decode(bytes) : String(message.body || "")
    var response = {
      ok: message.status >= 200 && message.status < 300,
      status: message.status,
      statusText: message.statusText || "",
      url: message.url || "",
      redirected: false,
      headers: {
        get: function (name) { var value = headerMap[String(name).toLowerCase()]; return value === undefined ? null : value },
        has: function (name) { return String(name).toLowerCase() in headerMap },
      },
      text: function () { return Promise.resolve(textBody) },
      json: function () { return Promise.resolve(JSON.parse(textBody)) },
      arrayBuffer: function () {
        if (bytes) return Promise.resolve(bytes.buffer)
        var encoded = new TextEncoder().encode(textBody)
        return Promise.resolve(encoded.buffer)
      },
    }
    pending.resolve(response)
  }

  self.fetch = function (input, init) {
    init = init || {}
    var url = typeof input === "string" ? input : (input && input.url) || String(input)
    try {
      url = new URL(url, self.location.href).href
    } catch (error) {
      // keep as is
    }
    var method = String((init.method || (input && input.method) || "GET")).toUpperCase()
    var headers = headersObject(init.headers || (input && input.headers))
    var body = init.body
    if (body !== undefined && body !== null && typeof body !== "string") {
      try { body = String(body) } catch (error) { body = null }
    }
    var id = "acde-fetch-" + (++fetchSeq)
    return new Promise(function (resolve, reject) {
      pendingFetch.set(id, { resolve: resolve, reject: reject })
      self.postMessage({ __acdeFetch: id, url: url, method: method, headers: headers, body: typeof body === "string" ? body : null })
    })
  }

  function makeFakePort(id) {
    var listeners = new Set()
    var port = {
      __acdeFakePort: true,
      onmessage: null,
      postMessage: function (data) {
        self.postMessage({ __acdePortOut: id, data: data })
      },
      addEventListener: function (type, listener) {
        if (type === "message" && typeof listener === "function") listeners.add(listener)
      },
      removeEventListener: function (type, listener) {
        if (type === "message") listeners.delete(listener)
      },
      start: function () {},
      close: function () {
        listeners.clear()
      },
      dispatch: function (data) {
        var event = { data: data, ports: [] }
        listeners.forEach(function (listener) {
          try {
            listener(event)
          } catch (error) {
            console.error(error)
          }
        })
        if (typeof port.onmessage === "function") {
          try {
            port.onmessage(event)
          } catch (error) {
            console.error(error)
          }
        }
      },
    }
    fakePorts.set(id, port)
    return port
  }

  function normalize(value, seen) {
    if (Array.isArray(value)) return value.map(function (item) { return normalize(item, seen) })
    if (value && typeof value === "object") {
      if (typeof value.__acdePortId === "string") return makeFakePort(value.__acdePortId)
      if (seen.has(value)) return seen.get(value)
      var out = {}
      seen.set(value, out)
      Object.keys(value).forEach(function (key) {
        out[key] = normalize(value[key], seen)
      })
      return out
    }
    return value
  }

  var origAdd = EventTarget.prototype.addEventListener
  var wrapped = new WeakMap()
  self.addEventListener = function (type, listener, options) {
    if (type === "message" && typeof listener === "function") {
      var wrapper = wrapped.get(listener)
      if (!wrapper) {
        wrapper = function (event) {
          var data = event && event.data
          if (data && typeof data === "object" && typeof data.__acdeFetchResult === "string") {
            deliverFetch(data)
            return
          }
          if (data && typeof data === "object" && typeof data.__acdePortIn === "string") {
            var port = fakePorts.get(data.__acdePortIn)
            try {
              self.postMessage({ __acdePortOut: data.__acdePortIn, data: { type: "acdeDebug", found: Boolean(port), keys: Object.keys(data.data || {}) } })
            } catch (error) {
              // ignore
            }
            if (port) port.dispatch(data.data)
            return
          }
          if (data && data.type) console.log("acde worker msg " + data.type + " " + (data.name || ""))
          var normalized = normalize(data, new WeakMap())
          if (data && data.name === "open" && !self.__acdeLoggedOpen) {
            self.__acdeLoggedOpen = true
            var payload = data.payload || {}
            console.log("acde open payload keys=" + Object.keys(payload).join(",") + " port=" + typeof payload.port + " marker=" + (payload.port && payload.port.__acdePortId) + " normalized=" + typeof (normalized && normalized.payload && normalized.payload.port) + " add=" + typeof (normalized && normalized.payload && normalized.payload.port && normalized.payload.port.addEventListener))
          }
          listener.call(self, { data: normalized, ports: [], origin: event && event.origin })
        }
        wrapped.set(listener, wrapper)
      }
      return origAdd.call(self, type, wrapper, options)
    }
    return origAdd.call(self, type, listener, options)
  }

  var onmessage = null
  try {
    Object.defineProperty(self, "onmessage", {
      configurable: true,
      get: function () { return onmessage },
      set: function (fn) {
        onmessage = fn
        if (typeof fn === "function") self.addEventListener("message", fn)
      },
    })
  } catch (error) {
    // ignore
  }

  try {
    // 强制 nbstore worker 走 globalThis 消息分支（它默认优先 onconnect + transfer）
    if ("onconnect" in self) delete self.onconnect
  } catch (error) {
    // ignore
  }
})()
