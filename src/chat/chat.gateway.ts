import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Message } from '@prisma/client';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import { ChatService } from './chat.service';

const room = (userId: string) => `user:${userId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Real-time delivery. Each authenticated socket joins ONLY its own user room;
 * a message is emitted to the sender's and receiver's rooms — never broadcast.
 * (CORS for the socket server is applied by CorsIoAdapter in main.ts.)
 */
@WebSocketGateway()
export class ChatGateway implements OnGatewayConnection {
  private readonly logger = new Logger(ChatGateway.name);
  @WebSocketServer() server!: Server;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly chat: ChatService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const raw: string | undefined = client.handshake.auth?.token ?? client.handshake.headers.authorization;
      const token = raw?.startsWith('Bearer ') ? raw.slice(7) : raw;
      if (!token) throw new Error('missing token');
      const payload = await this.jwt.verifyAsync<{ sub: string }>(token);
      const user = await this.prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true, deletedAt: true, suspendedAt: true } });
      if (!user || user.deletedAt || user.suspendedAt) throw new Error('inactive user');
      client.data.userId = user.id;
      client.data.window = { start: Date.now(), count: 0 };
      await client.join(room(user.id));
    } catch {
      client.emit('error', 'Unauthorized');
      client.disconnect(true);
    }
  }

  /** Emit a stored message to both participants' devices. */
  push(message: Message) {
    this.server?.to(room(message.senderId)).to(room(message.receiverId)).emit('newMessage', message);
  }

  @SubscribeMessage('sendMessage')
  async onSend(@MessageBody() data: { receiverId?: string; content?: string }, @ConnectedSocket() client: Socket) {
    const userId: string | undefined = client.data.userId;
    if (!userId) return { error: 'Unauthorized' };

    // 30 messages / minute / socket
    const w = client.data.window as { start: number; count: number };
    if (Date.now() - w.start > 60_000) Object.assign(w, { start: Date.now(), count: 0 });
    if (++w.count > 30) return { error: 'You are sending messages too quickly' };

    if (!data || typeof data.receiverId !== 'string' || !UUID.test(data.receiverId) || typeof data.content !== 'string') return { error: 'Invalid message' };
    try {
      const message = await this.chat.send(userId, data.receiverId, data.content);
      this.push(message);
      return { message };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }
}
