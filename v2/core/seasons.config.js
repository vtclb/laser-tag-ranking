const seasonsConfig = {
  currentSeasonId: 'winter_2026_2027',
  endpoints: {
    gasUrl: 'https://script.google.com/macros/s/AKfycbzIuGIL5xC2gIhHKypLzTcz6ORApWZ-Q3uOqSlEZvZ6DriCmOSC24NgjXSYmZVP_QLgeA/exec'
  },
  leagues: {
    kids: { label: 'Молодша', aliases: [] },
    sundaygames: { label: 'Старша', aliases: ['olds', 'adults', 'sunday'] }
  },
  seasons: [
    { id: 'winter_2026_2027', uiLabel: 'Зима 2026–2027', enabled: true, dateStart: '2026-12-01', dateEnd: '2027-02-28', isStatic: false },
    { id: 'autumn_2026', uiLabel: 'Осінь 2026', enabled: true, dateStart: '2026-09-01', dateEnd: '2026-11-30', isStatic: true },
    { id: 'summer_2026', uiLabel: 'Літо 2026', enabled: true, dateStart: '2026-06-01', dateEnd: '2026-08-31', isStatic: true },
    { id: 'spring_2026', uiLabel: 'Весна 2026', enabled: true, dateStart: '2026-03-01', dateEnd: '2026-05-31', isStatic: true },
    { id: 'winter_2025_2026', uiLabel: 'Зима 2025–2026', enabled: true, dateStart: '2025-12-01', dateEnd: '2026-02-28', isStatic: true },
    { id: 'autumn_2025', uiLabel: 'Осінь 2025', enabled: true, dateStart: '2025-09-01', dateEnd: '2025-11-30', isStatic: true },
    { id: 'summer_2025', uiLabel: 'Літо 2025', enabled: true, dateStart: '2025-06-01', dateEnd: '2025-08-31', isStatic: true }
  ]
};

export default seasonsConfig;
