const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { query } = require('../db');

// ---------------------------------------------------------------------------------------------
// Live tracking with Socket.IO. The REST API keeps working as before (the apps can still ask
// GET /api/orders/:id/track); this adds push messages so the apps do not have to ask.
//
// Connect:   io(serverAddress, { auth: { token: '<the JWT from login>' } })
// Ask:       socket.emit('track:order', { order_id: 12 }, (answer) => ...)   -> { ok, order: { id, status, driver_location } }
//            socket.emit('untrack:order', { order_id: 12 })
// Receive:   'driver:location'  { order_id, lat, lng, at }       while a tracked order is active
//            'order:status'     { order_id, status, driver_id, at }   to the order's customer and driver, and to trackers
//            'job:assigned'     { order_id }                        to a driver when an order is given to him
// A user may track only his own orders (customer or assigned driver). Admins may track any order.
// The driver's position is never sent once an order is finished.
// ---------------------------------------------------------------------------------------------
let io = null;
const ACTIVE = ['driver_assigned', 'on_the_way'];
const MAX_TRACKED = 20;
const stamp = () => new Date().toISOString();

function attachRealtime(httpServer) {
  const origins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  io = new Server(httpServer, { cors: { origin: origins.length ? origins : '*' }, maxHttpBufferSize: 1e5 });

  io.use((socket, next) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('Missing token'));
    try {
      const p = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = { id: p.id, role: p.role };
      next();
    } catch {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    socket.join('user:' + socket.user.id);          // personal room: status changes and new jobs arrive here
    const tracked = new Set();

    socket.on('track:order', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const id = Number(payload && payload.order_id);
        if (!Number.isInteger(id) || id <= 0) return reply({ ok: false, error: 'order_id is required' });
        if (!tracked.has(id) && tracked.size >= MAX_TRACKED) return reply({ ok: false, error: 'You are tracking too many orders' });
        const r = await query(
          `SELECT o.id, o.status, o.customer_id, o.driver_id, d.updated_at,
                  ST_Y(d.current_location::geometry) AS lat, ST_X(d.current_location::geometry) AS lng
             FROM orders o LEFT JOIN drivers d ON d.user_id = o.driver_id WHERE o.id = $1`, [id]);
        const o = r.rows[0];
        const allowed = o && (socket.user.role === 'admin' || o.customer_id === socket.user.id || o.driver_id === socket.user.id);
        if (!allowed) return reply({ ok: false, error: 'Order not found' });
        socket.join('order:' + id);
        tracked.add(id);
        const showPosition = ACTIVE.includes(o.status) && o.lat !== null;
        reply({ ok: true, order: { id, status: o.status, driver_location: showPosition ? { lat: o.lat, lng: o.lng, at: o.updated_at } : null } });
      } catch (e) {
        reply({ ok: false, error: 'Something went wrong' });
      }
    });

    socket.on('untrack:order', (payload) => {
      const id = Number(payload && payload.order_id);
      socket.leave('order:' + id);
      tracked.delete(id);
    });
  });
  return io;
}

// An order changed status: tell the people tracking it, and its customer and driver
function emitOrderStatus(order) {
  if (!io || !order) return;
  const rooms = ['order:' + order.id];
  if (order.customer_id) rooms.push('user:' + order.customer_id);
  if (order.driver_id) rooms.push('user:' + order.driver_id);
  io.to(rooms).emit('order:status', { order_id: order.id, status: order.status, driver_id: order.driver_id || null, at: stamp() });
}
// An order was given to a driver
function emitJobAssigned(driverId, orderId) {
  if (io && driverId) io.to('user:' + driverId).emit('job:assigned', { order_id: orderId, at: stamp() });
}
// The driver moved: tell the people tracking the order
function emitDriverLocation(orderId, lat, lng) {
  if (io) io.to('order:' + orderId).emit('driver:location', { order_id: orderId, lat, lng, at: stamp() });
}

module.exports = { attachRealtime, emitOrderStatus, emitJobAssigned, emitDriverLocation };
