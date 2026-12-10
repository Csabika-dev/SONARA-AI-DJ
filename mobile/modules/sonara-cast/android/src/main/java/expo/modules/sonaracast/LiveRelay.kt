package expo.modules.sonaracast

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

// The phone's side of "cast the live mix": a tiny HTTP server on the local network that plays one live WebM/Opus
// stream to a Chromecast. The engine page encodes the mix (src/cast/castEncoder.js) and the app pushes the bytes
// here. Same rule as src/cast/webmLive.js: keep the WebM header (everything before the first Cluster), and let each
// listener join at the next Cluster start, so a late listener still gets a valid stream.
//
// GET /live.webm?t=<token>  → audio/webm until the stream stops. The token is random per cast and is the only key.
class LiveRelay {
  companion object {
    private val CLUSTER = byteArrayOf(0x1f, 0x43, 0xb6.toByte(), 0x75)
    private const val MAX_HEADER_BYTES = 256 * 1024
    private const val MAX_LISTENERS = 4
    private const val MAX_QUEUED_CHUNKS = 400 // ~100 s at 4 chunks a second; a listener this far behind is dropped
    private const val MAX_REQUEST_BYTES = 8 * 1024

    fun findCluster(bytes: ByteArray, from: Int = 0): Int {
      var i = maxOf(0, from)
      while (i + 3 < bytes.size) {
        if (bytes[i] == CLUSTER[0] && bytes[i + 1] == CLUSTER[1] && bytes[i + 2] == CLUSTER[2] && bytes[i + 3] == CLUSTER[3]) return i
        i++
      }
      return -1
    }

    /** The phone's Wi-Fi IPv4 address (a site-local address, Wi-Fi interfaces first), or null. */
    fun lanAddress(): String? {
      val candidates = mutableListOf<Pair<String, String>>()
      for (nif in NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()) {
        if (!nif.isUp || nif.isLoopback) continue
        for (addr in nif.inetAddresses.toList()) {
          if (addr is Inet4Address && addr.isSiteLocalAddress) candidates.add(nif.name to (addr.hostAddress ?: continue))
        }
      }
      return (candidates.firstOrNull { it.first.startsWith("wlan") } ?: candidates.firstOrNull())?.second
    }
  }

  private class Listener(val socket: Socket) {
    val queue = LinkedBlockingQueue<ByteArray>()
    var synced = false
    @Volatile var closed = false
  }

  private val lock = Any()
  private var header: ByteArray? = null
  private var pending = ByteArrayOutputStream()
  private var tail = ByteArray(0)
  private val listeners = mutableListOf<Listener>()
  private var server: ServerSocket? = null
  private var token: String = ""

  /** Starts serving a new stream (the previous one ends). → the URL a Chromecast plays, or null without Wi-Fi. */
  fun open(): String? {
    close()
    val ip = lanAddress() ?: return null
    val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
    val newToken = bytes.joinToString("") { "%02x".format(it) }
    val socket = ServerSocket()
    socket.reuseAddress = true
    socket.bind(InetSocketAddress(0))
    synchronized(lock) {
      token = newToken
      header = null
      pending = ByteArrayOutputStream()
      tail = ByteArray(0)
      server = socket
    }
    Thread({ acceptLoop(socket) }, "sonara-cast-accept").apply { isDaemon = true }.start()
    return "http://$ip:${socket.localPort}/live.webm?t=$newToken"
  }

  /** The next bytes of the stream, in order. Throws when no Cluster arrives within MAX_HEADER_BYTES. */
  fun push(chunk: ByteArray) {
    if (chunk.isEmpty()) return
    synchronized(lock) {
      if (server == null) return
      val h = header
      if (h == null) {
        pending.write(chunk)
        val all = pending.toByteArray()
        val at = findCluster(all)
        if (at < 0) {
          if (all.size > MAX_HEADER_BYTES) throw IllegalStateException("The cast stream is not live WebM")
          return
        }
        header = all.copyOfRange(0, at)
        val rest = all.copyOfRange(at, all.size)
        pending = ByteArrayOutputStream()
        tail = rest.copyOfRange(maxOf(0, rest.size - 3), rest.size)
        for (l in listeners) {
          l.queue.offer(header!!)
          l.synced = true
          offer(l, rest)
        }
        return
      }
      val joined = tail + chunk
      var joinAt = -2
      for (l in listeners) {
        if (l.synced) { offer(l, chunk); continue }
        if (joinAt == -2) joinAt = findCluster(joined)
        if (joinAt < 0) continue
        l.synced = true
        offer(l, joined.copyOfRange(joinAt, joined.size))
      }
      tail = joined.copyOfRange(maxOf(0, joined.size - 3), joined.size)
    }
  }

  fun listenerCount(): Int = synchronized(lock) { listeners.size }

  /** Stops serving: every listener's connection ends. */
  fun close() {
    val (s, ls) = synchronized(lock) {
      val pair = server to listeners.toList()
      server = null
      listeners.clear()
      token = ""
      header = null
      pair
    }
    try { s?.close() } catch (_: Exception) {}
    for (l in ls) drop(l)
  }

  private fun offer(l: Listener, bytes: ByteArray) {
    if (l.queue.size >= MAX_QUEUED_CHUNKS) { drop(l); return }
    l.queue.offer(bytes)
  }

  private fun drop(l: Listener) {
    l.closed = true
    l.queue.offer(ByteArray(0)) // wakes the writer
    try { l.socket.close() } catch (_: Exception) {}
  }

  private fun acceptLoop(socket: ServerSocket) {
    while (!socket.isClosed) {
      val client = try { socket.accept() } catch (_: Exception) { return }
      Thread({ serve(client) }, "sonara-cast-client").apply { isDaemon = true }.start()
    }
  }

  private fun readRequestHead(input: InputStream): String? {
    val buf = ByteArrayOutputStream()
    var last4 = 0
    while (buf.size() < MAX_REQUEST_BYTES) {
      val b = input.read()
      if (b < 0) return null
      buf.write(b)
      last4 = (last4 shl 8) or b
      if (last4 == 0x0d0a0d0a) return buf.toString("ISO-8859-1")
    }
    return null
  }

  private fun sameToken(a: String, b: String): Boolean =
    a.isNotEmpty() && b.isNotEmpty() && MessageDigest.isEqual(a.toByteArray(), b.toByteArray())

  private fun serve(client: Socket) {
    try {
      client.soTimeout = 10_000
      val head = readRequestHead(client.getInputStream()) ?: run { client.close(); return }
      val parts = head.substringBefore("\r\n").split(" ")
      val method = parts.getOrNull(0) ?: ""
      val target = parts.getOrNull(1) ?: ""
      val path = target.substringBefore("?")
      val given = target.substringAfter("?", "").split("&").firstOrNull { it.startsWith("t=") }?.removePrefix("t=") ?: ""
      val out = client.getOutputStream()
      fun reply(status: String) {
        out.write("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
        out.flush()
        client.close()
      }
      if (method != "GET" && method != "HEAD") return reply("405 Method Not Allowed")
      val listener = Listener(client)
      val accepted = synchronized(lock) {
        when {
          path != "/live.webm" || !sameToken(given, token) -> "404 Not Found"
          listeners.size >= MAX_LISTENERS -> "503 Service Unavailable"
          else -> {
            if (method == "GET") {
              header?.let { listener.queue.offer(it) }
              listeners.add(listener)
            }
            null
          }
        }
      }
      if (accepted != null) return reply(accepted)
      out.write(("HTTP/1.1 200 OK\r\nContent-Type: audio/webm\r\nCache-Control: no-store\r\n" +
        "Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n").toByteArray())
      out.flush()
      if (method == "HEAD") { client.close(); return }
      client.tcpNoDelay = true
      client.soTimeout = 0
      while (!listener.closed) {
        val bytes = listener.queue.poll(30, TimeUnit.SECONDS) ?: continue
        if (listener.closed || bytes.isEmpty()) break
        out.write(bytes)
        out.flush()
      }
    } catch (_: Exception) {
      // the player went away
    } finally {
      synchronized(lock) { listeners.removeAll { it.socket === client } }
      try { client.close() } catch (_: Exception) {}
    }
  }
}
