export function seed() {
  const teams = ["Los Pibes", "La Banda", "El Rejunte", "Barrio Norte"].map(
    (name, i) => ({
      name,
      id: "t" + i,
      color: ["#04b5ba", "#fa394f", "#7956ce", "#ffb329"][i],
      style: i,
    }),
  );
  const players = [
    "Nico Gómez",
    "Santi López",
    "Lucas Díaz",
    "Tomás Ruiz",
    "Leo Ríos",
    "Juan Castro",
    "Mateo Gil",
    "Fede Pérez",
    "Diego Paz",
    "Pablo Vera",
    "Agus Torres",
    "Facu Costa",
  ].map((name, i) => ({
    name,
    id: "p" + i,

    photo: [11, 12, 32, 52, 75, 22, 36, 41, 33, 46, 57, 59][i],
  }));
  const cups = [
    {
      name: "Liga Apertura",
      id: "c1",
      type: "Liga",
      teams: teams.map((t) => t.id),
    },
  ];
  const matches = [
    [0, 1],
    [2, 3, 2, 1],
    [0, 1, 4, 2],
    [1, 3, 3, 1],
    [0, 2, 3, 1],
    [1, 2, 2, 2],
    [0, 3, 4, 1],
    [2, 0, 0, 2],
    [3, 1, 0, 1],
  ].map(([a, b, x, y], i) => {
    const d = new Date();
    d.setDate(d.getDate() + 1 - i * 3);
    const attendees = players
      .filter((p, j) => (i ? [a, b].includes(j % 4) : j < 8))
      .map((p) => p.id);
    const stats = {};
    if (i)
      for (const [t, g] of [
        [a, x],
        [b, y],
      ]) {
        stats["p" + t] = [Math.max(0, g - 1), 0];
        stats["p" + (t + 4)] = [Math.min(g, 1), Math.max(0, g - 1)];
      }
    return {
      id: "m" + i,
      home: "t" + a,
      away: "t" + b,
      cup: "c1",
      date: d.toLocaleDateString("sv-SE"),
      time: "21:00",
      place: "Complejo La Canchita",
      cost: 48000,
      limit: 10,
      attendees,
      lineup: i
        ? Object.fromEntries(
            attendees.map((pid) => [
              pid,
              Number(pid.slice(1)) % 4 === a ? "home" : "away",
            ]),
          )
        : {},
      score: i ? [x, y] : null,
      stats,
    };
  });
  return { teams, players, cups, matches, demo: true };
}
