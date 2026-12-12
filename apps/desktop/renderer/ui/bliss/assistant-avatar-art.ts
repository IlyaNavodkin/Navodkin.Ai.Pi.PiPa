import type { AssistantAppearance } from "./types";

// These are the colors of the illustration. The launcher uses the surrounding UI theme.
export const ASSISTANT_AVATAR_PALETTE: Record<
  AssistantAppearance["color"],
  readonly [string, string]
> = {
  orange: ["#ffc6a3", "#ee946f"],
  blue: ["#a6d8ff", "#7ba9ee"],
  violet: ["#cfadff", "#a689ed"],
  green: ["#dafb93", "#a6d95a"],
  yellow: ["#ffe494", "#efbc53"],
  pink: ["#ffb5d4", "#e787b7"],
  mint: ["#b1f4d6", "#66d0b7"],
  cyan: ["#a5f3f6", "#54cedd"],
  indigo: ["#b4adf6", "#786bc9"],
};

type Silhouette = { path: string; faceY: number };

export const ASSISTANT_AVATAR_SHAPES: Record<AssistantAppearance["shape"], Silhouette> = {
  round: {
    path: "M 35 107 C 35 56 71 26 120 26 C 169 26 205 57 205 107 C 205 155 175 181 120 181 C 65 181 35 154 35 107 Z",
    faceY: 97,
  },
  triangle: {
    path: "M 26 126 C 40 93 69 55 97 34 C 114 21 137 20 155 34 C 184 59 205 94 218 126 C 233 161 214 177 187 182 C 158 187 84 187 52 181 C 23 175 15 153 26 126 Z",
    faceY: 111,
  },
  cloud: {
    path: "M 43 90 C 39 64 61 53 78 57 C 87 34 104 24 123 27 C 145 26 161 41 168 59 C 187 54 206 70 206 91 C 226 100 231 125 215 144 C 201 161 181 163 169 157 C 154 179 129 181 112 168 C 90 182 65 177 53 160 C 31 164 14 151 12 132 C 9 112 22 96 43 90 Z",
    faceY: 99,
  },
  star: {
    path: "M 106 31 Q 121 11 136 31 L 158 62 Q 164 69 173 70 L 204 75 Q 224 79 211 98 L 186 123 Q 182 128 183 137 L 189 162 Q 193 185 172 178 L 130 161 Q 122 157 113 161 L 73 180 Q 52 187 57 164 L 62 137 Q 63 129 56 123 L 29 100 Q 14 84 34 77 L 72 69 Q 80 68 87 59 Z",
    faceY: 95,
  },
  pixel: {
    path: "M 85 33 H 151 V 47 H 169 V 62 H 185 V 79 H 204 V 99 H 219 V 139 H 205 V 158 H 186 V 173 H 159 V 183 H 80 V 173 H 54 V 158 H 36 V 140 H 19 V 100 H 37 V 81 H 56 V 62 H 72 V 47 H 85 Z",
    faceY: 105,
  },
  pillow: {
    path: "M 75 31 C 106 26 144 26 173 32 C 205 39 214 58 214 104 C 214 145 206 169 169 178 C 144 183 94 183 67 178 C 34 172 25 152 25 108 C 25 57 42 37 75 31 Z",
    faceY: 97,
  },
  petal: {
    path: "M 83 54 C 85 32 102 19 122 19 C 142 19 157 34 160 55 C 181 44 201 52 211 69 C 223 88 216 103 199 115 C 217 125 221 143 211 159 C 199 176 178 178 159 164 C 154 184 137 193 119 192 C 100 192 85 181 81 164 C 60 177 39 174 29 157 C 19 141 21 126 40 113 C 23 103 20 87 30 70 C 42 51 61 45 83 54 Z",
    faceY: 95,
  },
  drop: {
    path: "M 99 37 C 114 15 129 15 144 38 C 165 69 197 101 197 132 C 197 163 172 183 121 183 C 70 183 43 163 43 133 C 43 104 76 69 99 37 Z",
    faceY: 111,
  },
  bean: {
    path: "M 26 109 C 20 81 36 54 65 53 C 84 52 99 60 114 51 C 135 37 163 31 183 42 C 209 55 220 86 212 117 C 200 161 164 173 114 177 C 62 181 35 156 26 109 Z",
    faceY: 103,
  },
  kite: {
    path: "M 95 37 C 112 22 130 20 147 35 C 165 52 198 78 211 98 C 220 116 211 131 198 142 C 180 158 149 184 125 184 C 100 185 73 164 51 147 C 26 127 20 111 34 92 C 49 72 75 55 95 37 Z",
    faceY: 95,
  },
  wave: {
    path: "M 38 83 C 41 62 62 52 80 62 C 95 37 129 30 151 50 C 158 55 163 62 166 67 C 183 65 197 75 201 93 C 220 103 227 125 220 145 C 213 167 185 175 165 161 C 143 181 106 180 85 163 C 70 173 51 174 34 167 C 9 155 8 128 19 109 C 24 100 30 90 38 83 Z",
    faceY: 105,
  },
};

export const ASSISTANT_AVATAR_EYES: Record<AssistantAppearance["eyes"], string> = {
  pill: "M -11 -3 A 11 11 0 0 1 11 -3 V 3 A 11 11 0 0 1 -11 3 Z",
  dot: "M -11 0 A 11 11 0 1 1 11 0 A 11 11 0 1 1 -11 0 Z",
  arc: "M -12 6 C -12 -3 -7 -9 0 -9 C 7 -9 12 -3 12 6 C 12 10 6 10 6 6 C 6 1 3 -3 0 -3 C -3 -3 -6 1 -6 6 C -6 10 -12 10 -12 6 Z",
  spark: "M -14 0 C -14 -9 -9 -15 0 -15 C 9 -15 14 -9 14 0 C 14 9 9 15 0 15 C -9 15 -14 9 -14 0 Z",
  square:
    "M -8 -12 H 8 Q 12 -12 12 -8 V 8 Q 12 12 8 12 H -8 Q -12 12 -12 8 V -8 Q -12 -12 -8 -12 Z",
  pupil: "M -14 0 C -14 -9 -9 -14 0 -14 C 9 -14 14 -9 14 0 C 14 9 9 14 0 14 C -9 14 -14 9 -14 0 Z",
};

export const ASSISTANT_AVATAR_MOUTHS: Record<AssistantAppearance["mouth"], string> = {
  smile:
    "M -13 22 C -9 31 9 31 13 22 C 15 18 20 20 18 24 C 12 39 -12 39 -18 24 C -20 20 -15 18 -13 22 Z",
  laugh: "M -15 21 Q -16 18 -12 18 H 12 Q 16 18 15 21 C 14 42 -14 42 -15 21 Z",
  grin: "M -16 22 Q -19 20 -16 18 C -9 21 7 21 17 18 Q 20 19 18 23 C 13 36 -9 39 -16 22 Z",
  dot: "M -8 26 A 8 8 0 1 1 8 26 A 8 8 0 1 1 -8 26 Z",
  wave: "M -20 21 C -17 32 -6 35 0 29 C 6 35 17 32 20 21 H 16 C 13 28 5 30 2 25 H -2 C -5 30 -13 28 -16 21 Z",
  line: "M -12 24 H 12 A 3 3 0 0 1 12 30 H -12 A 3 3 0 0 1 -12 24 Z",
};
