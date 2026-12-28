// 画面の全体で共有する状態。

export const state = {
  info: null, // /api/info の返り値
  outputs: [],
  selected: null, // 選んでいる出力の name
  selectedDoc: null,
  shutDown: false,
};
