
#[cfg(test)]
mod timing_probe {
    use super::*;
    use std::time::Instant;

    /// 只靠 parent 链求出树里的 pid，不读 cmd / memory。
    fn collect_tree_light(sys: &System, root: Pid) -> Vec<u32> {
        let mut children_of: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (pid, proc_) in sys.processes() {
            if let Some(parent) = proc_.parent() {
                children_of.entry(parent).or_default().push(*pid);
            }
        }
        let mut out = Vec::new();
        let mut stack = vec![root];
        let mut seen = std::collections::HashSet::new();
        while let Some(pid) = stack.pop() {
            if !seen.insert(pid) {
                continue;
            }
            out.push(pid.as_u32());
            if let Some(kids) = children_of.get(&pid) {
                stack.extend(kids.iter().copied());
            }
        }
        out
    }

    #[test]
    fn measure_refresh_cost() {
        // (a) 全量 + cmd + memory（当前实现）
        let t = Instant::now();
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing()
                .with_memory()
                .with_cmd(sysinfo::UpdateKind::Always),
        );
        let a = t.elapsed();
        let n = sys.processes().len();

        // (b) 全量、只要 pid/parent
        let t = Instant::now();
        let mut sys2 = System::new();
        sys2.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let b = t.elapsed();

        // (c) 全量只带 memory
        let t = Instant::now();
        let mut sys3 = System::new();
        sys3.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_memory(),
        );
        let c = t.elapsed();

        // (d) 先轻量全量求树，再只刷树内那几个
        let self_pid = Pid::from_u32(std::process::id());
        let t_total = Instant::now();
        let mut sys4 = System::new();
        sys4.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let light = t_total.elapsed();
        let pids: Vec<Pid> = collect_tree_light(&sys4, self_pid)
            .into_iter()
            .map(Pid::from_u32)
            .collect();
        let t = Instant::now();
        sys4.refresh_processes_specifics(
            ProcessesToUpdate::Some(&pids),
            false,
            ProcessRefreshKind::nothing()
                .with_memory()
                .with_cmd(sysinfo::UpdateKind::Always),
        );
        let d_detail = t.elapsed();
        let d_total = t_total.elapsed();

        println!("\n=== 全机 {n} 个进程 ===");
        println!("(a) All + cmd + memory   : {:?}", a);
        println!("(b) All 仅 pid/parent    : {:?}", b);
        println!("(c) All + memory         : {:?}", c);
        println!("(d) 树内 {} 个精确刷      : {:?}", pids.len(), d_detail);
        println!("    轻量全量 {:?} + 精确刷 {:?} => 总计 {:?}", light, d_detail, d_total);
        println!("cmd 开销 ≈ (a)-(c) = {:?}", a.saturating_sub(c));
    }
}
