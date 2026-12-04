use windows::Win32::{Foundation::HANDLE, System::Threading::*};

const EXECUTION_SPEED: u32 = 1;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Policy {
    control: u32,
    state: u32,
}

impl Policy {
    const ECO: Self = Self {
        control: EXECUTION_SPEED,
        state: EXECUTION_SPEED,
    };

    fn execution(self) -> Self {
        Self {
            control: self.control & EXECUTION_SPEED,
            state: self.state & EXECUTION_SPEED,
        }
    }

    fn with_execution(self, execution: Self) -> Self {
        Self {
            control: (self.control & !EXECUTION_SPEED) | execution.control,
            state: (self.state & !EXECUTION_SPEED) | execution.state,
        }
    }
}

// A record is created only when our write succeeds. Readback can fail after
// that write, so retain the record until restoration or target exit.
#[derive(Default)]
pub(super) struct Change(Option<Policy>);

impl Change {
    pub(super) fn apply(&mut self, target: impl Target) -> Result<(), ()> {
        let original = target.read()?;
        if original.execution() == Policy::ECO {
            return Ok(());
        }
        if self
            .0
            .is_some_and(|previous| previous != original.execution())
        {
            // Respect a new external execution policy. A controller can also
            // restore the original value during startup while changing a
            // different flag. Reapply the user's still-enabled preference
            // when the owning lifecycle next checks that unchanged baseline.
            return Err(());
        }
        let requested = original.with_execution(Policy::ECO);
        target.write(requested)?;
        self.0 = Some(original.execution());
        (target.read()? == requested).then_some(()).ok_or(())
    }

    pub(super) fn restore(&mut self, target: impl Target) -> Result<(), ()> {
        if let Some(original) = self.0 {
            let current = target.read()?;
            if current.execution() == Policy::ECO {
                // The Win32 SET call replaces the complete masks. Merge in
                // any other flags that changed since our original write.
                let restored = current.with_execution(original);
                target.write(restored)?;
                if target.read()? != restored {
                    return Err(());
                }
            }
            self.0 = None;
        }
        Ok(())
    }
}

pub(super) trait Target {
    fn read(&self) -> Result<Policy, ()>;
    fn write(&self, policy: Policy) -> Result<(), ()>;
}

#[derive(Clone, Copy)]
pub(super) enum WinTarget {
    Process(HANDLE),
    CurrentThread,
}

impl Target for WinTarget {
    fn read(&self) -> Result<Policy, ()> {
        // The public thread and process structs have the same versioned layout;
        // use each binding so the class and buffer always match.
        unsafe {
            match *self {
                Self::Process(handle) => {
                    let mut value = PROCESS_POWER_THROTTLING_STATE {
                        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                        ..Default::default()
                    };
                    GetProcessInformation(
                        handle,
                        ProcessPowerThrottling,
                        (&mut value as *mut PROCESS_POWER_THROTTLING_STATE).cast(),
                        size_of_val(&value) as u32,
                    )
                    .map_err(|_| ())?;
                    Ok(Policy {
                        control: value.ControlMask,
                        state: value.StateMask,
                    })
                }
                Self::CurrentThread => {
                    let mut value = THREAD_POWER_THROTTLING_STATE {
                        Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
                        ..Default::default()
                    };
                    GetThreadInformation(
                        GetCurrentThread(),
                        ThreadPowerThrottling,
                        (&mut value as *mut THREAD_POWER_THROTTLING_STATE).cast(),
                        size_of_val(&value) as u32,
                    )
                    .map_err(|_| ())?;
                    Ok(Policy {
                        control: value.ControlMask,
                        state: value.StateMask,
                    })
                }
            }
        }
    }

    fn write(&self, policy: Policy) -> Result<(), ()> {
        unsafe {
            match *self {
                Self::Process(handle) => {
                    let value = PROCESS_POWER_THROTTLING_STATE {
                        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                        ControlMask: policy.control,
                        StateMask: policy.state,
                    };
                    SetProcessInformation(
                        handle,
                        ProcessPowerThrottling,
                        (&value as *const PROCESS_POWER_THROTTLING_STATE).cast(),
                        size_of_val(&value) as u32,
                    )
                }
                Self::CurrentThread => {
                    let value = THREAD_POWER_THROTTLING_STATE {
                        Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
                        ControlMask: policy.control,
                        StateMask: policy.state,
                    };
                    SetThreadInformation(
                        GetCurrentThread(),
                        ThreadPowerThrottling,
                        (&value as *const THREAD_POWER_THROTTLING_STATE).cast(),
                        size_of_val(&value) as u32,
                    )
                }
            }
            .map_err(|_| ())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[derive(Default)]
    struct Fake {
        policy: Cell<Policy>,
        writes: Cell<usize>,
        blocked: Cell<bool>,
    }

    impl Target for &Fake {
        fn read(&self) -> Result<Policy, ()> {
            Ok(self.policy.get())
        }
        fn write(&self, value: Policy) -> Result<(), ()> {
            if self.blocked.get() {
                return Err(());
            }
            self.writes.set(self.writes.get() + 1);
            self.policy.set(value);
            Ok(())
        }
    }

    #[test]
    fn restores_system_management_or_explicit_policy_and_preserves_other_flags() {
        for original in [
            Policy::default(),
            Policy {
                control: 1,
                state: 0,
            },
        ] {
            let target = Fake::default();
            target.policy.set(original);
            let mut change = Change::default();
            change.restore(&target).unwrap();
            assert_eq!(target.writes.get(), 0);
            change.apply(&target).unwrap();
            change.apply(&target).unwrap();
            assert_eq!(target.writes.get(), 1);
            target.policy.set(Policy {
                control: 5,
                state: 5,
            });
            change.restore(&target).unwrap();
            assert_eq!(
                target.policy.get(),
                Policy {
                    control: 4 | original.control,
                    state: 4
                }
            );
        }
    }

    #[test]
    fn leaves_existing_eco_and_external_policy_changes_alone() {
        let target = Fake::default();
        target.policy.set(Policy::ECO);
        let mut change = Change::default();
        change.apply(&target).unwrap();
        change.restore(&target).unwrap();
        assert_eq!(target.writes.get(), 0);
        target.policy.set(Policy::default());
        change.apply(&target).unwrap();
        let external = Policy {
            control: 1,
            state: 0,
        };
        target.policy.set(external);
        assert!(change.apply(&target).is_err());
        change.restore(&target).unwrap();
        assert_eq!(target.policy.get(), external);
    }

    #[test]
    fn reapplies_after_controller_startup_restores_the_original_execution_bits() {
        let target = Fake::default();
        let mut change = Change::default();
        change.apply(&target).unwrap();
        target.policy.set(Policy {
            control: 4,
            state: 0,
        });
        change.apply(&target).unwrap();
        assert_eq!(
            target.policy.get(),
            Policy {
                control: 5,
                state: 1
            }
        );
        change.restore(&target).unwrap();
        assert_eq!(
            target.policy.get(),
            Policy {
                control: 4,
                state: 0
            }
        );
    }

    #[test]
    fn blocked_targets_fail_and_failed_restoration_retains_ownership() {
        let target = Fake::default();
        let mut change = Change::default();
        target.blocked.set(true);
        assert!(change.apply(&target).is_err());
        change.restore(&target).unwrap();
        target.blocked.set(false);
        change.apply(&target).unwrap();
        target.blocked.set(true);
        assert!(change.restore(&target).is_err());
        target.blocked.set(false);
        change.restore(&target).unwrap();
        assert_eq!(target.policy.get(), Policy::default());
    }
}
