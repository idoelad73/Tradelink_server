import 'dotenv/config';
import { createServer } from 'http';
import { Server as SocketIO } from 'socket.io';
import jwt from 'jsonwebtoken';
import app from './app.js';
import { connectDB } from './config/db.js';
import { setIO, roomFor } from './utils/realtime.js';
import { registerChatSocket } from './utils/chatSocket.js';
import { startBookingReminders } from './utils/bookingFlow.js';

const PORT = process.env.PORT || 3000;

const httpServer = createServer(app);

// ── Socket.io ─────────────────────────────────────────────────────────────────
const io = new SocketIO(httpServer, {
  cors: {
    origin: (origin, cb) => {
      if (!origin || origin.startsWith('http://localhost:') || origin === process.env.CLIENT_URL) {
        cb(null, true);
      } else {
        cb(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  },
});

// Auth middleware — verify JWT sent in handshake
io.use((socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('No token'));
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.userId   = decoded.id;
    socket.userType = decoded.type; // 'contractor' | 'trade'
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

io.on('connection', (socket) => {
  // Personal room — receives 'messages:changed' when one of this user's
  // booking / deposit / payment messages is created or changed
  if (socket.userId && socket.userType) socket.join(roomFor(socket.userType, socket.userId));

  // Project and direct chats — every join/message is access-checked
  registerChatSocket(io, socket);

  socket.on('disconnect', () => {});
});

// Expose io on the Express app so controllers can broadcast from REST endpoints
app.set('io', io);
setIO(io);

// ── Start ─────────────────────────────────────────────────────────────────────
connectDB().then(() => {
  httpServer.listen(PORT, () => {
    console.log(`TradeLink server running on port ${PORT}`);
  });
  // Reminder emails for bookings that wait for the contractor. Off unless
  // BOOKING_REMINDERS=on — set it on the LIVE server only, so a developer's
  // machine pointed at the live database never emails real customers.
  if (process.env.BOOKING_REMINDERS === 'on') {
    startBookingReminders();
    console.log('Booking reminders: on');
  }
});
