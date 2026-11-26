process.env.JWT_SECRET = "test";
process.env.SESSION_SECRET = "SESSION_SECRET";

import { createEndpoint, createRouter, defineRoom, defineServer, monitor, playground } from 'colyseus';
import { DatabaseDriver } from '@colyseus/database';
import { MyRoom } from '../MyRoom.ts';
import { database } from '../db/database.ts';

const seatRoom = defineRoom(MyRoom);

export const server = defineServer({
  // `database` boots under the Vite plugin too, and auto-mounts /auth/*
  database,
  driver: new DatabaseDriver({ database }),

  rooms: {
    my_room: seatRoom,
    // Compatibility aliases for links/tests that use the scenario's room name.
    my_room_2: seatRoom,
    seat_room: seatRoom,
    map_room: seatRoom,
  },

  express: (app) => {
    app.get('/express-hello', (req, res) => {
      res.json({ message: 'Hello from Express!' });
    });

    app.use('/playground', playground());
    app.use('/monitor', monitor());
  },

  routes: createRouter({
    hello: createEndpoint("/hello", { method: "GET" }, async (ctx) => {
      return { message: "Hello world!" };
    }),

    time: createEndpoint("/time", { method: "GET" }, async (ctx) => {
      return { time: Date.now() };
    }),
  }),
});
