import React, { createContext, useMemo, useState } from 'react';

export type HoveredColumnContextValue = {
	hovered: string | null;
	setHovered: (key: string | null) => void;
};

type HoveredColumnProviderProps = {
	children: React.ReactNode;
};

export const HoveredColumnContext = createContext<HoveredColumnContextValue>({
	hovered: null,
	setHovered: () => undefined,
});

export const HoveredColumnProvider: React.FC<HoveredColumnProviderProps> = ({ children }) => {
	const [hovered, setHovered] = useState<string | null>(null);
	const value = useMemo<HoveredColumnContextValue>(() => ({ hovered, setHovered }), [hovered]);

	return <HoveredColumnContext.Provider value={value}>{children}</HoveredColumnContext.Provider>;
};
