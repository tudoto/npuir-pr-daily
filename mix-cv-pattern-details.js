// The keys match the existing pattern card anchors.
const patternDetails = {
  "add-convert-layout": {
    match: "TCB 已启用；以普通 Vector producer 为例，MmadL1 的 DPS 输入是 rank-2 ND tensor、不是 bias，且尚未记录该 operand 的转换。BatchMmadL1 对应 rank-3。已是 rank-4 或 NZ2NZ 的 Fixpipe 特化输入会跳过。",
    before: `%v = hivm.hir.vadd ...
%r = hivm.hir.mmadL1 ins(%v, %b : ...) outs(...)`,
    after: `%v = hivm.hir.vadd ...
%fractal = hivm.hir.convert_layout ... %v ...
%r = hivm.hir.mmadL1 ins(%fractal, %b : ...) outs(...)`,
    related: ["insert-propagation","tcb-resolve"],
  },
  "insert-propagation": {
    match: "以 MmadL1 为例，命中 Cube structured op，且未被已有 Up/Down 标记覆盖。DPS 矩阵输入要求 L1，init 和结果对应 L0C。Matmul/MixMatmul/MixGroupMatmul 的输入要求 GM。",
    before: `%r = hivm.hir.mmadL1 ins(%a, %b : ...) outs(%acc : ...)
scf.yield %r : ...`,
    after: `%a1 = up %a [Cube, L1]
%b1 = up %b [Cube, L1]
%acc0 = up %acc [Cube, L0C]
%r = hivm.hir.mmadL1 ins(%a1, %b1 : ...) outs(%acc0 : ...)
%r0 = down %r [Cube, L0C]
scf.yield %r0 : ...`,
    related: ["propagate-up","propagate-down","a5-insertion"],
  },
  "a5-insertion": {
    match: "仅在支持 RegBase MixedCV 时注册。以 func.call 为例，callee 必须是 VF，且调用还没有这组标记。普通 func.call 不命中这条分支。",
    before: `%r = func.call @vf(%x) : (...) -> ...
scf.yield %r : ...`,
    after: `%xub = up %x [Vector, UB]
%r = func.call @vf(%xub) : (...) -> ...
%rub = down %r [Vector, UB]
scf.yield %rub : ...`,
    related: ["insert-propagation","propagate-up","propagate-down"],
  },
  "tcb-insertion": {
    match: "仅在 TCB 已启用时注册。匹配结果仍有使用者、尚未插标记的 Fixpipe；对 dst 与结果标记 CUBE_AND_VECTOR。",
    before: `%f = hivm.hir.fixpipe ins(%src : ...) outs(%dst : ...)
%v = hivm.hir.vadd ins(%f, %bias : ...) outs(...)`,
    after: `%joint = up %dst [CUBE_AND_VECTOR]
%f = hivm.hir.fixpipe ins(%src : ...) outs(%joint : ...)
%fd = down %f [CUBE_AND_VECTOR]
%v = hivm.hir.vadd ins(%fd, %bias : ...) outs(...)`,
    related: ["tcb-resolve","resolve"],
  },
  "propagate-up": {
    match: "根节点是当前轮允许传播的 Up cast。以下例子中，输入来自可穿透的 tensor.cast，定义没有 Down 标记；直接跨 RegionBranch 的通用分支只在 ALL 轮尝试。",
    before: `%s = tensor.cast %x : tensor<16xf16> to tensor<?xf16>
%u = up %s [Vector, UB]
// Vector consumer 使用 %u`,
    after: `%xu = up %x [Vector, UB]
%s = tensor.cast %xu : tensor<16xf16> to tensor<?xf16>
%sd = down %s [Vector, UB]
%u = up %sd [Vector, UB]`,
    related: ["insert-propagation","control-flow","resolve"],
  },
  "propagate-down": {
    match: "根节点是当前轮允许传播的 Down cast，结果不是 int/index/float 标量。跳过已是 Up cast 的使用者；示例展示普通 op 分支。直接跨 region 边在 ALL 轮尝试。",
    before: `%xd = down %x [Vector, UB]
%s = tensor.cast %xd : tensor<16xf16> to tensor<?xf16>
scf.yield %s : tensor<?xf16>`,
    after: `%xd = down %x [Vector, UB]
%xu = up %xd [Vector, UB]
%s = tensor.cast %xu : tensor<16xf16> to tensor<?xf16>
%sd = down %s [Vector, UB]
scf.yield %sd : tensor<?xf16>`,
    related: ["insert-propagation","control-flow","resolve"],
  },
  "control-flow": {
    match: "仅在 L0C、UB、L1 轮注册。对一个 forwarded-value group，候选须是唯一最高频，且覆盖至少一半的 shaped Up/Down 站点。以下只展示两个分支给出相同 L0C 标记时的汇合结果。",
    before: `%r = scf.if %cond -> (tensor<16x16xf32>) {
  scf.yield %then_down : tensor<16x16xf32>
} else {
  scf.yield %else_down : tensor<16x16xf32>
}
%u = up %r [Vector, UB]`,
    after: `%r = scf.if %cond -> (tensor<16x16xf32>) {
  // 分支侧标记省略
  scf.yield %then : tensor<16x16xf32>
} else {
  scf.yield %else : tensor<16x16xf32>
}
%d = down %r [Cube, L0C]
%u = up %d [Vector, UB]`,
    related: ["propagate-up","propagate-down","resolve","tcb-resolve"],
  },
  "resolve": {
    match: "Up 的第一个输入必须直接是 Down cast 的结果。以下命中 GM→UB；分支选择还考虑 core type，例如任一端为 CUBE_AND_VECTOR 时可能合并局部地址空间需求。",
    before: `%d = down %arg [GM]
%u = up %d [Vector, UB]`,
    after: `%src = up %d [GM]
%dst = up %tmp [Vector, UB]
%v = hivm.hir.load ins(%src : ...) outs(%dst : ...)
%vd = down %v [Vector, UB]
%u = up %vd [Vector, UB]`,
    related: ["propagate-up","propagate-down","tcb-resolve","remove-redundant"],
  },
  "tcb-resolve": {
    match: "TCB 已开启，且 Up 直接读取 Down。以下命中两端为具体空间的 L0C→UB；若生产端已是带 CUBE_AND_VECTOR 标记的 Fixpipe，且消费端要求 UB，则走已有 Fixpipe 的重建分支。",
    before: `%d = down %acc [Cube, L0C]
%u = up %d [Vector, UB]`,
    after: `%f = hivm.hir.fixpipe ins(%d : ...) outs(%ub_tmp : ...)
%fd = down %f [Vector, UB]
%u = up %fd [Vector, UB]
// 省略 Fixpipe 输入与 dst 上新建的 Up 标记`,
    related: ["tcb-insertion","control-flow","resolve"],
  },
  "remove-redundant": {
    match: "匹配相邻 Down→Up→Down→Up 四段链，中间的 Up 必须只有一个 use。改写时以首个 Down 替换中间的 Down，再删除中间 Up。",
    before: `%d0 = down %x [Vector, UB]
%u0 = up %d0 [Vector, UB]
%d1 = down %u0 [Vector, UB]
%u1 = up %d1 [Vector, UB]`,
    after: `%d0 = down %x [Vector, UB]
%u1 = up %d0 [Vector, UB]`,
    related: ["resolve","propagate-down"],
  },
  "clone-multi-space": {
    match: "完成首批传播后单独运行。cast 分支要求 CUBE_AND_VECTOR 与恰好两个地址空间；普通 op 分支从多地址空间标记构造按空间的 clone，要求处理的结果具备对应的多空间 Down。下面展示普通 op 分支的中间状态。",
    before: `%u = up %x [CUBE_AND_VECTOR, UB|L1]
%r = tensor.cast %u : tensor<16xf16> to tensor<?xf16>
%d = down %r [CUBE_AND_VECTOR, UB|L1]`,
    after: `%u0 = up %x [Vector, UB]
%r0 = tensor.cast %u0 : tensor<16xf16> to tensor<?xf16>
%d0 = down %r0 [Vector, UB]
%u1 = up %x [Cube, L1]
%r1 = tensor.cast %u1 : tensor<16xf16> to tensor<?xf16>
%d1 = down %r1 [Cube, L1]
%d = down (%d0, %d1) [CUBE_AND_VECTOR, UB|L1]`,
    related: ["propagate-up","propagate-down","resolve"],
  },
};

for (const [id, detail] of Object.entries(patternDetails)) {
  const card = document.getElementById(id);
  const panel = document.createElement('details');
  panel.className = 'pattern-detail';
  panel.innerHTML = '<summary>匹配条件与 MLIR 示例</summary>' +
    '<h5>匹配条件</h5><p></p><div class="ir-compare">' +
    '<div><h5>改写前</h5><pre><code></code></pre></div>' +
    '<div><h5>改写后</h5><pre><code></code></pre></div></div>' +
    '<h5>衔接 Pattern</h5><div class="links"></div>';
  panel.querySelector('p').textContent = detail.match;
  const examples = panel.querySelectorAll('pre code');
  examples[0].textContent = detail.before;
  examples[1].textContent = detail.after;

  for (const relatedId of detail.related) {
    const link = document.createElement('a');
    link.href = '#' + relatedId;
    link.textContent = document.querySelector('#' + relatedId + ' h4').textContent;
    panel.querySelector('.links').append(link);
  }
  card.append(panel);
}

function revealPatternDetail() {
  const card = document.getElementById(location.hash.slice(1));
  const panel = card?.querySelector('.pattern-detail');
  if (panel) panel.open = true;
}

window.addEventListener('hashchange', revealPatternDetail);
revealPatternDetail();
