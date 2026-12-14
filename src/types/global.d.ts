/// <reference types="node" />

declare module 'next/server.js' {
  export class NextRequest extends Request {
    readonly nextUrl: URL;
    readonly ip?: string;
    readonly cookies: {
      get(name: string): { name: string; value: string } | undefined;
      getAll(): { name: string; value: string }[];
      has(name: string): boolean;
      set(name: string, value: string): void;
      delete(name: string): void;
    };
  }

  export class NextResponse<Body = any> extends Response {
    static json<T = any>(body: T, init?: ResponseInit): NextResponse<T>;
    static redirect(url: string | URL, status?: number): NextResponse;
    static next(init?: { request?: { headers?: Headers } }): NextResponse;
    cookies: {
      get(name: string): { name: string; value: string } | undefined;
      getAll(): { name: string; value: string }[];
      has(name: string): boolean;
      set(name: string, value: string, options?: any): void;
      delete(name: string): void;
    };
  }
}

declare module 'next/server' {
  export * from 'next/server.js';
}

declare module 'next/headers.js' {
  export function cookies(): Promise<{
    get(name: string): { name: string; value: string } | undefined;
    getAll(): { name: string; value: string }[];
    has(name: string): boolean;
    set(name: string, value: string, options?: any): void;
    delete(name: string): void;
  }>;
}

declare module 'next/headers' {
  export * from 'next/headers.js';
}

