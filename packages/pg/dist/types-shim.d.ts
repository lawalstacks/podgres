export declare const types: {
    builtins: Record<string, number>;
    setTypeParser(oid: number | number[], parser: (value: string) => any): void;
    getTypeParser(oid: number): (value: string) => any;
};
