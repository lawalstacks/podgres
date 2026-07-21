export declare class DatabaseError extends Error {
    severity: string;
    code: string;
    detail?: string;
    hint?: string;
    position?: string;
    internalPosition?: string;
    internalQuery?: string;
    where?: string;
    schema?: string;
    table?: string;
    column?: string;
    dataType?: string;
    constraint?: string;
    file?: string;
    line?: string;
    routine?: string;
    constructor(msg: string, code?: string, severity?: string);
}
export declare function createErrorFromResponse(err: any): DatabaseError;
