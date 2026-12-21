import { createSubscriberClient } from '../../config/redis.js';
import { logger } from '../../config/logger.js';

class TrackingPubSubGateway {
  constructor() {
    this.subscriber = null;
    this.channels = new Map(); // channel -> Set<callback>
  }

  ensureSubscriber() {
    if (this.subscriber) return this.subscriber;

    this.subscriber = createSubscriberClient('sse-shared-gateway');

    this.subscriber.on('message', (channel, message) => {
      const listeners = this.channels.get(channel);
      if (!listeners || listeners.size === 0) return;

      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch (err) {
        logger.warn({ err, channel }, 'Invalid JSON message on tracking channel');
        return;
      }

      for (const listener of listeners) {
        try {
          listener(parsed);
        } catch (err) {
          logger.warn({ err, channel }, 'SSE listener error');
        }
      }
    });

    this.subscriber.on('ready', async () => {
      const activeChannels = Array.from(this.channels.keys());
      if (activeChannels.length > 0) {
        try {
          await this.subscriber.subscribe(...activeChannels);
        } catch (err) {
          logger.error({ err }, 'Failed to re-subscribe tracking channels on Redis reconnect');
        }
      }
    });

    return this.subscriber;
  }

  async subscribe(orderId, listener) {
    const channel = `order:updates:${orderId}`;
    const sub = this.ensureSubscriber();

    let listeners = this.channels.get(channel);
    const isFirst = !listeners;
    if (!listeners) {
      listeners = new Set();
      this.channels.set(channel, listeners);
    }
    listeners.add(listener);

    if (isFirst) {
      try {
        await sub.subscribe(channel);
      } catch (err) {
        listeners.delete(listener);
        if (listeners.size === 0) {
          this.channels.delete(channel);
        }
        throw err;
      }
    }

    return async () => {
      await this.unsubscribe(orderId, listener);
    };
  }

  async unsubscribe(orderId, listener) {
    const channel = `order:updates:${orderId}`;
    const listeners = this.channels.get(channel);
    if (!listeners) return;

    listeners.delete(listener);
    if (listeners.size === 0) {
      this.channels.delete(channel);
      if (this.subscriber) {
        try {
          await this.subscriber.unsubscribe(channel);
        } catch (err) {
          logger.warn({ err, channel }, 'Failed to unsubscribe tracking channel');
        }
      }
    }
  }

  async close() {
    this.channels.clear();
    if (this.subscriber) {
      this.subscriber.removeAllListeners('message');
      this.subscriber.removeAllListeners('ready');
      try {
        await this.subscriber.quit();
      } catch {
        this.subscriber.disconnect();
      }
      this.subscriber = null;
    }
  }
}

export const trackingGateway = new TrackingPubSubGateway();
export default trackingGateway;
