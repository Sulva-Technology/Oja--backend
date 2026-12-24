import { Injectable } from '@nestjs/common';
import type { Server } from 'socket.io';

/** Lets any service push an event to one user's open tabs. The chat gateway owns the socket. */
@Injectable()
export class RealtimeService {
  private server: Server | null = null;

  attach(server: Server) {
    this.server = server;
  }

  toUser(userId: string, event: string, payload: unknown) {
    this.server?.to(`user:${userId}`).emit(event, payload);
  }

  disconnectSession(sessionId: string) {
    this.server?.in(`session:${sessionId}`).disconnectSockets(true);
  }
}
