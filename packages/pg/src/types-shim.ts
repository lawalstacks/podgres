import { builtins, TypeOverridesImpl } from './types';

const typeOverrides = new TypeOverridesImpl();

export const types = {
	builtins,
	setTypeParser(oid: number | number[], parser: (value: string) => any): void {
		if (Array.isArray(oid)) {
			oid.forEach((o) => typeOverrides.setTypeParser(o, parser));
		} else {
			typeOverrides.setTypeParser(oid, parser);
		}
	},
	getTypeParser(oid: number): (value: string) => any {
		return typeOverrides.getTypeParser(oid);
	},
};
