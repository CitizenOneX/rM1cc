//! Framebuffer access and e-paper refresh for the reMarkable 1 (i.MX EPDC).
//!
//! The framebuffer is RGB565, addressed in portrait. Drawing only changes
//! memory; nothing appears until a region is sent to the display controller
//! with a waveform.

use crate::device::{FB_PATH, SCREEN_H, SCREEN_W};
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Rect { x, y, w, h }
    }

    pub const SCREEN: Rect = Rect::new(0, 0, SCREEN_W, SCREEN_H);

    /// Clip to the screen. Returns None if nothing is left.
    pub fn clipped(self) -> Option<Rect> {
        let x0 = self.x.max(0);
        let y0 = self.y.max(0);
        let x1 = (self.x + self.w).min(SCREEN_W);
        let y1 = (self.y + self.h).min(SCREEN_H);
        if x1 <= x0 || y1 <= y0 {
            None
        } else {
            Some(Rect::new(x0, y0, x1 - x0, y1 - y0))
        }
    }
}

/// Waveform mode numbers for the rM1 panel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Waveform {
    Init = 0,
    Du = 1,
    Gc16 = 2,
    Gc16Fast = 3,
    A2 = 4,
    /// Called GL16 elsewhere, but on this panel it is a ~3.4 s multi-flash
    /// waveform that leaves wrong greys. Kept for the test card only.
    Gl16 = 5,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum UpdateMode {
    Partial = 0,
    Full = 1,
}

/// Let the controller pick the waveform table for the panel's temperature.
const TEMP_USE_AMBIENT: i32 = 0x1000;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct MxcRect {
    top: u32,
    left: u32,
    width: u32,
    height: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UpdateHead {
    region: MxcRect,
    waveform_mode: u32,
    update_mode: u32,
    update_marker: u32,
    temp: i32,
    flags: u32,
    dither_mode: i32,
    quant_bit: i32,
}

/// `struct mxcfb_update_data`: the head above followed by the alt-buffer
/// block (physical address, width, height, region), 72 bytes in total.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UpdateData72 {
    head: UpdateHead,
    alt_phys_addr: u32,
    alt_width: u32,
    alt_height: u32,
    alt_region: MxcRect,
}

/// Some i.MX kernels put a virtual address at the start of the alt-buffer
/// block (76 bytes). The head is identical. Tried only if the kernel rejects
/// the 72-byte request.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UpdateData76 {
    head: UpdateHead,
    alt_virt_addr: u32,
    alt_phys_addr: u32,
    alt_width: u32,
    alt_height: u32,
    alt_region: MxcRect,
}

#[repr(C)]
struct MarkerData {
    update_marker: u32,
    collision_test: u32,
}

const fn iow(nr: u32, size: usize) -> u32 {
    (1 << 30) | ((size as u32) << 16) | ((b'F' as u32) << 8) | nr
}
const fn iowr(nr: u32, size: usize) -> u32 {
    (3 << 30) | ((size as u32) << 16) | ((b'F' as u32) << 8) | nr
}

const SEND_UPDATE_72: u32 = iow(0x2E, std::mem::size_of::<UpdateData72>());
const SEND_UPDATE_76: u32 = iow(0x2E, std::mem::size_of::<UpdateData76>());
const WAIT_FOR_UPDATE_COMPLETE: u32 = iowr(0x2F, std::mem::size_of::<MarkerData>());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateAbi {
    Bytes72,
    Bytes76,
}

/// Something pixels can be drawn on: the real framebuffer, or memory in tests.
pub trait Surface {
    fn fill(&mut self, rect: Rect, colour: u16);
    fn set(&mut self, x: i32, y: i32, colour: u16);
}

/// A surface that ignores drawing: for working out what area a drawing
/// operation would touch.
pub struct NullSurface;

impl Surface for NullSurface {
    fn fill(&mut self, _rect: Rect, _colour: u16) {}
    fn set(&mut self, _x: i32, _y: i32, _colour: u16) {}
}

/// An in-memory surface the size of the screen, for tests and simulation.
pub struct MemSurface {
    pub pixels: Vec<u16>,
}

impl MemSurface {
    pub fn new() -> Self {
        MemSurface { pixels: vec![WHITE; (SCREEN_W * SCREEN_H) as usize] }
    }
    pub fn get(&self, x: i32, y: i32) -> u16 {
        self.pixels[(y * SCREEN_W + x) as usize]
    }
}

impl Default for MemSurface {
    fn default() -> Self {
        Self::new()
    }
}

impl Surface for MemSurface {
    fn fill(&mut self, rect: Rect, colour: u16) {
        let Some(r) = rect.clipped() else { return };
        for y in r.y..r.y + r.h {
            let o = (y * SCREEN_W + r.x) as usize;
            self.pixels[o..o + r.w as usize].fill(colour);
        }
    }
    fn set(&mut self, x: i32, y: i32, colour: u16) {
        if (0..SCREEN_W).contains(&x) && (0..SCREEN_H).contains(&y) {
            self.pixels[(y * SCREEN_W + x) as usize] = colour;
        }
    }
}

pub struct Framebuffer {
    file: File,
    ptr: *mut u8,
    len: usize,
    stride: usize,
    next_marker: u32,
    abi: Option<UpdateAbi>,
}

/// 4-bit grey (0 = black, 15 = white) to RGB565.
pub fn grey16(level: u8) -> u16 {
    let v = (level.min(15) as u16) * 17;
    ((v >> 3) << 11) | ((v >> 2) << 5) | (v >> 3)
}

pub const BLACK: u16 = 0x0000;
pub const WHITE: u16 = 0xFFFF;

impl Framebuffer {
    pub fn open() -> io::Result<Self> {
        let file = OpenOptions::new().read(true).write(true).open(FB_PATH)?;
        // Stride is 1408 pixels (2816 bytes) for the 1404-wide panel.
        let stride = 2816usize;
        let len = stride * SCREEN_H as usize;
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        Ok(Framebuffer { file, ptr: ptr as *mut u8, len, stride, next_marker: 1, abi: None })
    }

    /// Which `MXCFB_SEND_UPDATE` layout the kernel accepted, once known.
    pub fn update_abi(&self) -> Option<UpdateAbi> {
        self.abi
    }


    /// Queue a refresh of `rect` and return its marker.
    pub fn update(&mut self, rect: Rect, waveform: Waveform, mode: UpdateMode) -> io::Result<u32> {
        let r = rect.clipped().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "empty region"))?;
        let marker = self.next_marker;
        self.next_marker = self.next_marker.wrapping_add(1).max(1);
        let head = UpdateHead {
            region: MxcRect { top: r.y as u32, left: r.x as u32, width: r.w as u32, height: r.h as u32 },
            waveform_mode: waveform as u32,
            update_mode: mode as u32,
            update_marker: marker,
            temp: TEMP_USE_AMBIENT,
            flags: 0,
            dither_mode: 0,
            quant_bit: 0,
        };
        let fd = self.file.as_raw_fd();
        if self.abi != Some(UpdateAbi::Bytes76) {
            let data = UpdateData72 { head, ..Default::default() };
            if unsafe { libc::ioctl(fd, SEND_UPDATE_72 as _, &data) } == 0 {
                self.abi = Some(UpdateAbi::Bytes72);
                return Ok(marker);
            }
            let err = io::Error::last_os_error();
            if self.abi.is_some() || err.raw_os_error() != Some(libc::ENOTTY) {
                return Err(err);
            }
        }
        let data = UpdateData76 { head, ..Default::default() };
        if unsafe { libc::ioctl(fd, SEND_UPDATE_76 as _, &data) } == 0 {
            self.abi = Some(UpdateAbi::Bytes76);
            return Ok(marker);
        }
        Err(io::Error::last_os_error())
    }

    /// Block until the refresh identified by `marker` has finished.
    pub fn wait(&self, marker: u32) -> io::Result<()> {
        wait_on(&self.file, marker)
    }

    /// A handle another thread can use to wait for refreshes, so the thread
    /// that draws never has to block.
    pub fn waiter(&self) -> io::Result<Waiter> {
        Ok(Waiter { file: self.file.try_clone()? })
    }
}

fn wait_on(file: &File, marker: u32) -> io::Result<()> {
    let mut data = MarkerData { update_marker: marker, collision_test: 0 };
    let r = unsafe { libc::ioctl(file.as_raw_fd(), WAIT_FOR_UPDATE_COMPLETE as _, &mut data) };
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub struct Waiter {
    file: File,
}

impl Waiter {
    /// Block until the refresh identified by `marker` has finished.
    pub fn wait(&self, marker: u32) -> io::Result<()> {
        wait_on(&self.file, marker)
    }
}

impl Framebuffer {
    /// The pixels of `rect`, to put back later with `paste`.
    pub fn copy(&self, rect: Rect) -> Vec<u8> {
        let Some(r) = rect.clipped() else { return Vec::new() };
        let mut out = Vec::with_capacity((r.w * r.h * 2) as usize);
        for y in r.y..r.y + r.h {
            let off = y as usize * self.stride + r.x as usize * 2;
            out.extend_from_slice(unsafe { std::slice::from_raw_parts(self.ptr.add(off), r.w as usize * 2) });
        }
        out
    }

    pub fn paste(&mut self, rect: Rect, pixels: &[u8]) {
        let Some(r) = rect.clipped() else { return };
        let line = r.w as usize * 2;
        if pixels.len() != line * r.h as usize {
            return;
        }
        for (i, y) in (r.y..r.y + r.h).enumerate() {
            let off = y as usize * self.stride + r.x as usize * 2;
            unsafe { std::slice::from_raw_parts_mut(self.ptr.add(off), line) }.copy_from_slice(&pixels[i * line..(i + 1) * line]);
        }
    }
}

impl Surface for Framebuffer {
    fn fill(&mut self, rect: Rect, colour: u16) {
        let Some(r) = rect.clipped() else { return };
        for y in r.y..r.y + r.h {
            let off = y as usize * self.stride + r.x as usize * 2;
            debug_assert!(off + r.w as usize * 2 <= self.len);
            let row = unsafe { std::slice::from_raw_parts_mut(self.ptr.add(off) as *mut u16, r.w as usize) };
            row.fill(colour);
        }
    }

    fn set(&mut self, x: i32, y: i32, colour: u16) {
        if (0..SCREEN_W).contains(&x) && (0..SCREEN_H).contains(&y) {
            let off = y as usize * self.stride + x as usize * 2;
            unsafe { (self.ptr.add(off) as *mut u16).write(colour) };
        }
    }
}

impl Drop for Framebuffer {
    fn drop(&mut self) {
        unsafe { libc::munmap(self.ptr as *mut _, self.len) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ioctl_numbers() {
        assert_eq!(SEND_UPDATE_72, 0x4048_462E);
        assert_eq!(SEND_UPDATE_76, 0x404C_462E);
        assert_eq!(WAIT_FOR_UPDATE_COMPLETE, 0xC008_462F);
    }

    #[test]
    fn grey_endpoints() {
        assert_eq!(grey16(0), BLACK);
        assert_eq!(grey16(15), WHITE);
    }

    #[test]
    fn clipping() {
        assert_eq!(Rect::new(-10, -10, 20, 20).clipped(), Some(Rect::new(0, 0, 10, 10)));
        assert_eq!(Rect::new(1400, 1870, 50, 50).clipped(), Some(Rect::new(1400, 1870, 4, 2)));
        assert_eq!(Rect::new(2000, 0, 5, 5).clipped(), None);
    }
}
