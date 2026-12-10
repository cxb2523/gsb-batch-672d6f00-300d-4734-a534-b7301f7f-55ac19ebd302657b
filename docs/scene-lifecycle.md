# 三维视图生命周期一致性修复

日期：2026-12-10。基线：`58d4fca`。范围：离线三维装箱工作区的 Three.js 场景生命周期，包括主题切换、容器尺寸变更与自动/手动模式往返。

## 复现的问题

- `syncThreeTheme` 只更新颜色，却通过 `scene.remove → dispose → 新建 GridHelper` 重建网格，主题切换瞬间会出现缺网格的一帧；盒子边框和阴影颜色完全不受主题影响，浅色主题下仍是深色描边。
- 容器尺寸变更时，框体与网格缩放、阴影相机范围会更新，但清理顺序是先 `disposeMesh` 再 `scene.remove`，释放与移除之间若触发绘制就会显示已释放的 GPU 资源。
- 模式往返依赖 `switchMode` 直接遍历 `placedItems` 重建网格：若已有网格未清空（或一次批量放入在 `await` 边界被模式切换打断），就会出现重复或丢失的盒子。`displayAutoResult`、时间轴回放与撤销也各自维护一套网格增删逻辑。
- 主题切换反复重建 `GridHelper` 及其 geometry/material，切换次数越多产生的对象越多；几何体与材质未在重建时释放会持续上升。

## 修改

- `tokens.css` 新增 `--scene-box-edge`、`--scene-selection`、`--scene-shadow-color`、`--scene-shadow-opacity`，深浅主题各自给值。
- `disposeObject3D`：先脱离父节点再释放 geometry/material，重复调用安全；释放了选中框对象时同步清空 `selectionBoxHelper` 引用。
- `paintGridTheme`：原地重写 `GridHelper` 的顶点颜色（中轴线用 major 色），复用同一实例，避免重建造成的缺帧与累计对象。
- `applyBinScale`：把网格缩放、阴影平面、坐标轴位置/缩放、方向光位置与阴影相机视锥、点光位置统一放到一处，尺寸变更时一次应用。
- `applySceneTheme`：背景、外壳、边线、网格、阴影、盒子边框、选中框全部原地改色，不新建对象。
- `rebuildContainerFrame`：先建新框体再挂到场景，最后释放旧框体，避免无框帧。
- `reconcileManualMeshes` / `reconcileAutoMeshes`：以当前模式的数据为准幂等对齐 `renderedItemMeshes` 与场景——补齐缺失、释放多余/已脱离、同步位置；`switchMode`、`showStep`、`displayAutoResult`、批量放入、撤销、尺寸变更都复用它，从结构上排除重复与丢失。
- `createBoxMesh`/`createSelectionHelper` 使用主题色；`updateContainer3D` 在尺寸变更后重挂选中手柄与选中框到重建后的网格。

## 回归验证

- `tests/helpers/scene-lifecycle.cjs`（接入 `tests/browser.cjs`）：主题色随令牌、主题往返无残留、20 轮主题/模式往返后几何数与场景子对象数不增长、尺寸变更同步更新框体/网格/坐标轴/阴影范围、已排布盒子数量与 id/位置在尺寸与模式往返后保持。
- `tests/helpers/manual-issues.cjs` 新增的模式切换打断批量放入断言在修复后仍通过。
- 临时探针（不入库）额外覆盖：选中状态下改尺寸后手柄/选中框指向重建网格且尺寸/位置一致、连续翻转零几何增长、时间轴回放在任意步数下渲染集合与几何数一致、`restore-best` 与播放结束后几何数回到满布局值、20 轮真实放入/主题/开关/改尺寸后 GPU 几何数与场景对象数收敛。

运行：`npm run check`、`npm test`、`npm run test:random`、`npm run test:browser`。

未验证：真实手机触控、多 GPU 驱动差异、Safari/Firefox、数小时持续运行的实际内存曲线。网格仍是固定 200 单位的单一实例并按尺寸缩放，超过该范围的极端尺寸下网格视觉密度会变稀。
