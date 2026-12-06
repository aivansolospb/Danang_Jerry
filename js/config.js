// Application configuration: Da Nang beach edge segments, apartment features, map defaults, storage keys

export const CONFIG = {
  dataUrl: "./data/listings.json",
  // Set your Cloudflare Worker URL after `npx wrangler deploy` (e.g. "https://danang-crm-api.yourname.workers.dev")
  apiBaseUrl: "https://danang-crm-api.aivansolo-spb.workers.dev",
  botUsername: "DaNangJerry_bot",
  jerryTelegram: "GaHy1708",
  jerryPhone: "84901949125",
  storageKey: "danang_crm_store_v1",
  schemeStorageKey: "danang_crm_scheme",
  renderBatchSize: 60,
  soonThresholdDays: 14,
  mapDefaultCenter: [16.054, 108.238],
  mapDefaultZoom: 13,
};

// Da Nang beach promenade / sand edge segments (measuring to the beach edge, not out into the water)
export const DANANG_BEACH_SEGMENTS = [
  {
    id: "man_thai",
    name: "Mân Thái",
    points: [
      [16.1035, 108.2598],
      [16.0920, 108.2512],
      [16.0840, 108.2476],
    ],
  },
  {
    id: "pham_van_dong",
    name: "Phạm Văn Đồng",
    points: [
      [16.0840, 108.2476],
      [16.0756, 108.2454],
      [16.0680, 108.2446],
    ],
  },
  {
    id: "my_khe",
    name: "Mỹ Khê",
    points: [
      [16.0680, 108.2446],
      [16.0602, 108.2462],
      [16.0500, 108.2474],
    ],
  },
  {
    id: "bac_my_an",
    name: "Bắc Mỹ An",
    points: [
      [16.0500, 108.2474],
      [16.0408, 108.2494],
      [16.0260, 108.2552],
    ],
  },
  {
    id: "non_nuoc",
    name: "Non Nước",
    points: [
      [16.0260, 108.2552],
      [16.0028, 108.2672],
      [15.9720, 108.2815],
    ],
  },
  {
    id: "nguyen_tat_thanh",
    name: "Nguyễn Tất Thành",
    points: [
      [16.0785, 108.2102],
      [16.0744, 108.1842],
      [16.0862, 108.1518],
    ],
  },
];

export const FEATURE_DEFS = [
  { id: "pool", icon: "🏊", i18nKey: "featPool" },
  { id: "bbq", icon: "🍖", i18nKey: "featBbq" },
  { id: "gym", icon: "🏋️", i18nKey: "featGym" },
  { id: "balcony", icon: "🌿", i18nKey: "featBalcony" },
  { id: "pet_friendly", icon: "🐾", i18nKey: "featPets" },
  { id: "washer", icon: "🧺", i18nKey: "featWasher" },
  { id: "dryer", icon: "🌀", i18nKey: "featDryer" },
  { id: "elevator", icon: "🛗", i18nKey: "featElevator" },
  { id: "cleaning", icon: "🧹", i18nKey: "featCleaning" },
  { id: "bathtub", icon: "🛁", i18nKey: "featBathtub" },
  { id: "sea_view", icon: "🌊", i18nKey: "featSeaView" },
  { id: "river_view", icon: "🌉", i18nKey: "featRiverView" },
  { id: "mountain_view", icon: "⛰️", i18nKey: "featMountainView" },
  { id: "city_view", icon: "🌆", i18nKey: "featCityView" },
  { id: "rooftop", icon: "🏙", i18nKey: "featRooftop" },
  { id: "workspace", icon: "💻", i18nKey: "featWorkspace" },
  { id: "parking", icon: "🛵", i18nKey: "featParking" },
  { id: "sauna", icon: "🧖", i18nKey: "featSauna" },
  { id: "brand_new", icon: "✨", i18nKey: "featBrandNew" },
  { id: "near_beach", icon: "🏖️", i18nKey: "featNearBeach" },
  { id: "kitchen", icon: "🍳", i18nKey: "featKitchen" },
  { id: "smart_tv", icon: "📺", i18nKey: "featSmartTv" },
  { id: "security", icon: "🔒", i18nKey: "featSecurity" },
];

export const ROOM_RANK = {
  Penthouse: 6,
  "House/Villa": 5,
  "3BR": 4,
  Duplex: 3,
  "2BR": 2,
  "1BR": 1,
  Studio: 0,
  Other: 0,
};
