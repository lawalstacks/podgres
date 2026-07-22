import { EventEmitter } from 'events';
export declare function setWSConfig(url: string, apiKey: string): void;
export declare function getWSConfig(): {
    url: string;
    apiKey: string;
};
export declare class Socket extends EventEmitter {
    private ws;
    private wsUrl;
    private retryCount;
    connecting: boolean;
    writable: boolean;
    destroyed: boolean;
    readable: boolean;
    allowHalfOpen: boolean;
    connect(port: number, host: string, callback?: () => void): this;
    private openWebSocket;
    private reconnect;
    write(buffer: Buffer | string, encoding?: string, callback?: (err?: Error) => void): boolean;
    write(buffer: Buffer | string, cb?: (err?: Error) => void): boolean;
    end(data?: Buffer | string, encoding?: string, callback?: () => void): void;
    destroy(): void;
    setNoDelay(noDelay?: boolean): this;
    setKeepAlive(enable?: boolean, initialDelay?: number): this;
    ref(): this;
    unref(): this;
    address(): {
        port: number;
        family: string;
        address: string;
    };
    toString(): string;
}
export declare function connect(options: any, connectionListener?: () => void): Socket;
export declare function createConnection(options: any, connectionListener?: () => void): Socket;
export declare function isIP(input: string): number;
declare const _default: {
    Socket: typeof Socket;
    connect: typeof connect;
    createConnection: typeof createConnection;
    isIP: typeof isIP;
};
export default _default;
