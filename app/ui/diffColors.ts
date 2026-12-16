export type DiffColors = {
	strong: string;
	tint: string;
};

export const diffColors = {
	added: { strong: '#2e7d32', tint: '#d7ecd5' },
	removed: { strong: '#c62828', tint: '#f6d5d5' },
	changed: { strong: '#1565c0', tint: '#d5e4f6' },
	environment: { strong: '#6b6b6b', tint: '#e2e2e2' },
} satisfies Record<string, DiffColors>;
