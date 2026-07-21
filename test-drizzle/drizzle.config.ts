import { defineConfig } from 'drizzle-kit';

export default defineConfig({
	schema: './db/schema.ts',
	out: './migrations',
	dialect: 'postgresql',
	dbCredentials: {
		url: 'postgresql://placeholder:placeholder@localhost:5432/podgres',
	},
});
