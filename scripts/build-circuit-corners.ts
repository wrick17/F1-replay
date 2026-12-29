/** Writes the numbered corners of every circuit, in recorded coordinates and lap order. */
const OUTPUT = "src/modules/replay/data/circuitCorners.json";
const CIRCUITS = [
  2, 4, 6, 7, 9, 10, 14, 15, 19, 22, 23, 39, 46, 49, 55, 61, 63, 65, 70, 144, 149, 150, 151, 152,
];

/** Corners with a widely used name, by circuit key and turn number. The others show their number. */
const NAMES: Record<number, Record<string, string>> = {
  2: {
    1: "Abbey", 2: "Farm", 3: "Village", 4: "The Loop", 5: "Aintree", 6: "Brooklands",
    7: "Luffield", 8: "Woodcote", 9: "Copse", 10: "Maggotts", 11: "Becketts", 12: "Becketts",
    13: "Becketts", 14: "Chapel", 15: "Stowe", 16: "Vale", 17: "Club", 18: "Club",
  },
  4: { 1: "Nelson Piquet", 2: "Lewis Hamilton", 4: "Nigel Mansell", 11: "Jean Alesi" },
  6: {
    2: "Tamburello", 3: "Tamburello", 4: "Tamburello", 5: "Villeneuve", 6: "Villeneuve", 7: "Tosa",
    9: "Piratella", 11: "Acque Minerali", 12: "Acque Minerali", 13: "Acque Minerali",
    14: "Variante Alta", 15: "Variante Alta", 17: "Rivazza", 18: "Rivazza",
  },
  7: {
    1: "La Source", 2: "Eau Rouge", 3: "Raidillon", 4: "Raidillon", 5: "Les Combes",
    6: "Les Combes", 7: "Malmedy", 8: "Bruxelles", 10: "Pouhon", 11: "Pouhon", 12: "Fagnes",
    13: "Fagnes", 14: "Campus", 15: "Stavelot", 16: "Blanchimont", 17: "Blanchimont",
    18: "Bus Stop", 19: "Bus Stop",
  },
  14: {
    1: "Senna S", 2: "Senna S", 3: "Curva do Sol", 4: "Descida do Lago", 5: "Descida do Lago",
    6: "Ferradura", 7: "Ferradura", 8: "Laranjinha", 9: "Pinheirinho", 10: "Bico de Pato",
    11: "Mergulho", 12: "Junção", 13: "Café",
  },
  15: { 1: "Elf", 2: "Elf", 3: "Renault", 4: "Repsol", 5: "Seat", 9: "Campsa", 10: "La Caixa" },
  19: { 1: "Niki Lauda", 3: "Remus", 9: "Jochen Rindt" },
  22: {
    1: "Sainte Dévote", 3: "Massenet", 4: "Casino", 5: "Mirabeau", 6: "Fairmont Hairpin",
    7: "Mirabeau Bas", 8: "Portier", 9: "Tunnel", 10: "Nouvelle Chicane", 11: "Nouvelle Chicane",
    12: "Tabac", 13: "Louis Chiron", 14: "Louis Chiron", 15: "Piscine", 16: "Piscine",
    18: "La Rascasse", 19: "Antony Noghès",
  },
  23: { 1: "Senna S", 2: "Senna S", 8: "Pont de la Concorde", 10: "L'Épingle", 14: "Wall of Champions" },
  39: {
    1: "Rettifilo", 2: "Rettifilo", 3: "Curva Grande", 4: "Roggia", 5: "Roggia", 6: "Lesmo 1",
    7: "Lesmo 2", 8: "Ascari", 9: "Ascari", 10: "Ascari", 11: "Alboreto",
  },
  46: {
    3: "S Curves", 4: "S Curves", 5: "S Curves", 6: "S Curves", 7: "Dunlop", 8: "Degner 1",
    9: "Degner 2", 11: "Hairpin", 13: "Spoon", 14: "Spoon", 15: "130R", 16: "Casio Triangle",
    17: "Casio Triangle",
  },
  55: {
    1: "Tarzan", 2: "Gerlach", 3: "Hugenholtz", 4: "Hunserug", 7: "Scheivlak", 8: "Masters",
    11: "Hans Ernst", 12: "Hans Ernst", 14: "Arie Luyendyk",
  },
  61: { 1: "Sheares", 7: "Memorial" },
  63: { 1: "Michael Schumacher" },
  65: { 1: "Moisés Solana", 2: "Moisés Solana", 3: "Moisés Solana", 6: "Rebaque", 17: "Nigel Mansell" },
};

type Corner = { number: number; letter?: string; trackPosition: { x: number; y: number } };

const circuits: Record<string, { turn: string; name?: string; x: number; y: number }[]> = {};
for (const key of CIRCUITS) {
  const response = await fetch(`https://api.multiviewer.app/api/v1/circuits/${key}/2026`);
  if (!response.ok) throw new Error(`Circuit ${key}: ${response.status}`);
  const { corners } = (await response.json()) as { corners: Corner[] };
  if (!corners?.length) throw new Error(`Circuit ${key} has no corners`);
  circuits[key] = corners.map(({ number, letter = "", trackPosition: { x, y } }) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Circuit ${key}: bad corner`);
    const turn = `${number}${letter}`;
    const name = NAMES[key]?.[turn];
    return { turn, ...(name && { name }), x: Math.round(x), y: Math.round(y) };
  });
}
await Bun.write(OUTPUT, `${JSON.stringify(circuits)}\n`);
console.log(`Wrote ${Object.keys(circuits).length} circuits to ${OUTPUT}`);
export {};
