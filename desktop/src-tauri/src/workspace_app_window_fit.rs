//! Local macOS selected-window sizing, using only public CG and AX APIs.
//! No IPC/network transport. Caller owns an explicit, revocable window session.

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub(crate) window_id: u32,
    pub(crate) pid: i32,
    pub(crate) title: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub(crate) struct Point { pub(crate) x: f64, pub(crate) y: f64 }
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub(crate) struct Size { pub(crate) width: f64, pub(crate) height: f64 }
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub(crate) struct Rect { pub(crate) origin: Point, pub(crate) size: Size }

#[derive(Clone, Debug)]
pub(crate) struct WindowGeometry { pub(crate) selection: Selection, pub(crate) rect: Rect }

fn same_bounds(a: Rect, b: Rect) -> bool {
    [a.origin.x-b.origin.x, a.origin.y-b.origin.y, a.size.width-b.size.width,
     a.size.height-b.size.height].iter().all(|n| n.is_finite() && n.abs() <= 1.0)
}

fn unique_match(target: &WindowGeometry, candidates: &[WindowGeometry]) -> Option<usize> {
    if target.selection.pid <= 0 || target.selection.title.is_empty() { return None; }
    let mut matches = candidates.iter().enumerate().filter(|(_, c)| {
        c.selection.pid == target.selection.pid &&
        c.selection.title == target.selection.title && same_bounds(c.rect, target.rect)
    });
    let first = matches.next()?.0;
    if matches.next().is_some() { None } else { Some(first) }
}

pub(crate) fn permitted_size(size: Size, min: Size, max: Size) -> bool {
    [size.width,size.height,min.width,min.height,max.width,max.height]
        .iter().all(|n| n.is_finite() && *n > 0.0)
        && size.width >= min.width && size.height >= min.height
        && size.width <= max.width && size.height <= max.height
}

/// A physical Fit may be undone only while its acknowledged geometry remains
/// the current selected-session revision. Any externally observed drift burns
/// the original-size restoration authority for this session.
#[derive(Clone, Debug)]
pub(crate) struct OriginalSize {
    original: Size,
    valid: bool,
    fitted_revision: Option<u32>,
}
impl OriginalSize {
    pub(crate) fn new(original: Size, min: Size, max: Size) -> Self {
        Self { original, valid: permitted_size(original, min, max), fitted_revision: None }
    }
    pub(crate) fn supported(&self) -> bool { self.valid }
    pub(crate) fn drift(&mut self) { self.valid = false; self.fitted_revision = None; }
    pub(crate) fn fitted(&mut self, revision: u32) {
        if self.valid { self.fitted_revision = Some(revision); }
    }
    pub(crate) fn restore(&self, revision: u32) -> Option<Size> {
        if self.valid && self.fitted_revision == Some(revision) { Some(self.original) } else { None }
    }
    pub(crate) fn restored(&mut self) { self.fitted_revision = None; }
}

/// Preserve source aspect; downscale only if either capture dimension exceeds the cap.
pub(crate) fn proportional_capture_size(width: usize, height: usize) -> Option<(usize,usize)> {
    if width == 0 || height == 0 { return None; }
    let scale = (3840.0 / width as f64).min(2160.0 / height as f64).min(1.0);
    Some((((width as f64 * scale).round() as usize).max(1),
          ((height as f64 * scale).round() as usize).max(1)))
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use std::{ffi::{c_char,c_void,CString,CStr}, ptr, thread, time::Duration};
    type CF = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const SINT32: i32 = 3;
    const SINT64: i32 = 4;
    const AX_POINT: i32 = 1;
    const AX_SIZE: i32 = 2;
    #[link(name="CoreFoundation",kind="framework")]
    extern "C" {
        fn CFRelease(v: CF);
        fn CFGetTypeID(v: CF) -> usize;
        fn CFEqual(a: CF, b: CF) -> u8;
        fn CFArrayGetTypeID() -> usize;
        fn CFArrayGetCount(arr: CF) -> isize;
        fn CFArrayGetValueAtIndex(arr: CF, index: isize) -> CF;
        fn CFDictionaryGetValue(dict: CF, key: CF) -> CF;
        fn CFStringGetTypeID() -> usize;
        fn CFStringCreateWithCString(alloc: CF, text: *const c_char, encoding:u32) -> CF;
        fn CFStringGetCString(value: CF, buf: *mut c_char, cap:isize, encoding:u32) -> bool;
        fn CFNumberGetValue(number:CF, kind:i32, value:*mut c_void)->bool;
    }
    #[link(name="CoreGraphics",kind="framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option:u32, relative:u32)->CF;
        fn CGRectMakeWithDictionaryRepresentation(dict:CF, rect:*mut Rect)->bool;
        fn CGPreflightScreenCaptureAccess()->bool;
    }
    #[link(name="ApplicationServices",kind="framework")]
    extern "C" {
        fn AXIsProcessTrusted()->bool;
        fn AXUIElementCreateApplication(pid:i32)->CF;
        fn AXUIElementGetTypeID()->usize;
        fn AXUIElementGetPid(el:CF,pid:*mut i32)->i32;
        fn AXUIElementCopyAttributeValue(el:CF,attr:CF,result:*mut CF)->i32;
        fn AXUIElementIsAttributeSettable(el:CF,attr:CF,settable:*mut u8)->i32;
        fn AXUIElementSetAttributeValue(el:CF,attr:CF,value:CF)->i32;
        fn AXValueGetTypeID()->usize;
        fn AXValueGetType(value:CF)->i32;
        fn AXValueGetValue(value:CF,kind:i32,out:*mut c_void)->bool;
        fn AXValueCreate(kind:i32,value:*const c_void)->CF;
    }
    #[link(name="CoreFoundation",kind="framework")]
    extern "C" { fn CFRetain(v:CF)->CF; }

    struct Owned(CF);
    impl Owned {
        unsafe fn new(raw:CF)->Option<Self> { if raw.is_null() { None } else { Some(Self(raw)) } }
        fn raw(&self)->CF { self.0 }
    }
    impl Drop for Owned { fn drop(&mut self) { unsafe { CFRelease(self.0) } } }

    unsafe fn key(s:&str)->Option<Owned> {
        let text=CString::new(s).ok()?;
        Owned::new(CFStringCreateWithCString(ptr::null(),text.as_ptr(),UTF8))
    }
    unsafe fn string(v:CF)->Option<String> {
        if v.is_null() || CFGetTypeID(v)!=CFStringGetTypeID() { return None; }
        let mut buf=[0 as c_char;4096];
        if !CFStringGetCString(v,buf.as_mut_ptr(),buf.len() as isize,UTF8) { return None; }
        CStr::from_ptr(buf.as_ptr()).to_str().ok().map(str::to_owned)
    }
    unsafe fn number(v:CF)->Option<i64> {
        if v.is_null() { return None; }
        let mut wide=0i64;
        if CFNumberGetValue(v,SINT64,&mut wide as *mut i64 as *mut c_void) { return Some(wide); }
        let mut narrow=0i32;
        if CFNumberGetValue(v,SINT32,&mut narrow as *mut i32 as *mut c_void) { Some(narrow as i64) } else { None }
    }
    unsafe fn attr(el:CF, name:&str)->Option<Owned> {
        let name=key(name)?;
        let mut result=ptr::null();
        if AXUIElementCopyAttributeValue(el,name.raw(),&mut result)==0 { Owned::new(result) } else { None }
    }
    unsafe fn geometry(el:CF)->Option<Rect> {
        let p=attr(el,"AXPosition")?;
        let s=attr(el,"AXSize")?;
        if CFGetTypeID(p.raw())!=AXValueGetTypeID() || CFGetTypeID(s.raw())!=AXValueGetTypeID()
            || AXValueGetType(p.raw())!=AX_POINT || AXValueGetType(s.raw())!=AX_SIZE { return None; }
        let mut result=Rect::default();
        if !AXValueGetValue(p.raw(),AX_POINT,&mut result.origin as *mut Point as *mut c_void)
            || !AXValueGetValue(s.raw(),AX_SIZE,&mut result.size as *mut Size as *mut c_void) { return None; }
        Some(result)
    }

    unsafe fn owner_cg_windows(selection:&Selection)->Option<Vec<WindowGeometry>> {
        let list=Owned::new(CGWindowListCopyWindowInfo(1<<4,0))?;
        let pid=key("kCGWindowOwnerPID")?;
        let id=key("kCGWindowNumber")?;
        let title=key("kCGWindowName")?;
        let layer=key("kCGWindowLayer")?;
        let bounds=key("kCGWindowBounds")?;
        let mut windows=Vec::new();
        for i in 0..CFArrayGetCount(list.raw()) {
            let d=CFArrayGetValueAtIndex(list.raw(),i);
            if d.is_null() || number(CFDictionaryGetValue(d,pid.raw()))!=Some(selection.pid as i64)
                || number(CFDictionaryGetValue(d,layer.raw()))!=Some(0) { continue; }
            let window_id=match number(CFDictionaryGetValue(d,id.raw())).and_then(|n| u32::try_from(n).ok()) {
                Some(n)=>n,None=>continue,
            };
            let title=match string(CFDictionaryGetValue(d,title.raw())) { Some(s) if !s.is_empty()=>s,_=>continue };
            let b=CFDictionaryGetValue(d,bounds.raw());
            let mut rect=Rect::default();
            if b.is_null() || !CGRectMakeWithDictionaryRepresentation(b,&mut rect) { continue; }
            windows.push(WindowGeometry{selection:Selection{window_id,pid:selection.pid,title},rect});
        }
        Some(windows)
    }

    fn resolve(selection:&Selection)->Result<(Owned,WindowGeometry),String> {
        unsafe {
            if !AXIsProcessTrusted() || !CGPreflightScreenCaptureAccess() {
                return Err("Grant Accessibility and Screen Recording permission in System Settings.".into());
            }
            if selection.pid<=0 || selection.pid==std::process::id() as i32 || selection.window_id==0 || selection.title.is_empty() {
                return Err("Selected window identity is invalid.".into());
            }
            let cg=owner_cg_windows(selection).ok_or("Selected window unavailable.")?;
            let matching:Vec<_>=cg.iter().filter(|w| w.selection==*selection).collect();
            if matching.len()!=1 { return Err("Selected window identity is missing or ambiguous.".into()); }
            let target=matching[0];
            if unique_match(target,&cg).is_none() { return Err("Selected window identity is ambiguous.".into()); }
            let app=Owned::new(AXUIElementCreateApplication(selection.pid)).ok_or("Selected app unavailable.")?;
            let unavailable = "The selected app is not exposing its windows through Accessibility. Bring the selected window forward and choose it again; preview-only Fit remains available.";
            let wins=attr(app.raw(),"AXWindows").ok_or(unavailable)?;
            if CFGetTypeID(wins.raw())!=CFArrayGetTypeID() || CFArrayGetCount(wins.raw())==0 {
                return Err(unavailable.into());
            }
            let mut candidates=Vec::new();
            let mut elements=Vec::new();
            for i in 0..CFArrayGetCount(wins.raw()) {
                let el=CFArrayGetValueAtIndex(wins.raw(),i);
                if el.is_null() || CFGetTypeID(el)!=AXUIElementGetTypeID() { continue; }
                let mut pid=0;
                if AXUIElementGetPid(el,&mut pid)!=0 || pid!=selection.pid { continue; }
                let candidate_title=attr(el,"AXTitle").and_then(|v|string(v.raw()));
                if candidate_title.as_deref()!=Some(selection.title.as_str()) { continue; }
                let Some(rect)=geometry(el) else { return Err("Matching AX window has unavailable geometry.".into()); };
                candidates.push(WindowGeometry{selection:selection.clone(),rect});
                elements.push(el);
            }
            let i=unique_match(target,&candidates).ok_or_else(|| {
                let matches=candidates.iter().filter(|candidate|same_bounds(candidate.rect,target.rect)).count();
                if matches>1 {
                    "Multiple accessibility windows match the selected identity. Choose a uniquely identifiable window; preview-only Fit remains available."
                } else {
                    "The selected window is not exposing matching Accessibility geometry. Bring it forward and choose it again; preview-only Fit remains available."
                }
            })?;
            let el=Owned::new(CFRetain(elements[i])).ok_or("Selected window unavailable.")?;
            let size=key("AXSize").ok_or("Resize unavailable.")?;
            let mut settable=0;
            if AXUIElementIsAttributeSettable(el.raw(),size.raw(),&mut settable)!=0 || settable==0 {
                return Err("Selected window does not support resizing.".into());
            }
            Ok((el,target.clone()))
        }
    }

    pub(crate) fn capability(selection:&Selection)->Result<Rect,String> { Ok(resolve(selection)?.1.rect) }

    /// Local selected-window resize, one bounded write with postcondition. No retries.
    /// Keep all capture/input suspended until a matching frame revision arrives.
    pub(crate) fn resize(selection:&Selection,target:Size,min:Size,max:Size, before_write:impl Fn()->Result<(),String>)->Result<Rect,String> {
        if !permitted_size(target,min,max) { return Err("Requested window size is outside bounds.".into()); }
        let (el,before)=resolve(selection)?;
        let (confirmed,confirmed_geometry)=resolve(selection)?;
        unsafe {
            if CFEqual(el.raw(),confirmed.raw())==0 || !same_bounds(before.rect,confirmed_geometry.rect) {
                return Err("Selected window changed before resizing.".into());
            }
            let val=Owned::new(AXValueCreate(AX_SIZE,&target as *const Size as *const c_void))
                .ok_or("Invalid window size.")?;
            let attr=key("AXSize").ok_or("Resize unavailable.")?;
            // Revalidate host session revocation and exact selected geometry
            // after potentially slow AX lookup, immediately before mutation.
            // The OS call itself cannot be atomically rolled back after dispatch.
            before_write()?;
            if AXUIElementSetAttributeValue(confirmed.raw(),attr.raw(),val.raw())!=0 {
                return Err("Selected window rejected resizing.".into());
            }
            for _ in 0..10 {
                thread::sleep(Duration::from_millis(50));
                let (after_el,after)=resolve(selection)?;
                if CFEqual(confirmed.raw(),after_el.raw())==0 { return Err("Selected window changed after resizing.".into()); }
                if (after.rect.size.width-target.width).abs()<=1.0 && (after.rect.size.height-target.height).abs()<=1.0 {
                    return Ok(after.rect);
                }
            }
        }
        Err("Selected window did not accept the requested dimensions.".into())
    }
}

#[cfg(target_os="macos")]
pub(crate) use platform::{capability,resize};

#[cfg(test)]
mod tests {
    use super::*;
    fn geo(pid:i32,id:u32,title:&str,x:f64)->WindowGeometry {
        WindowGeometry{selection:Selection{window_id:id,pid,title:title.into()},rect:Rect{
            origin:Point{x,y:10.0},size:Size{width:640.0,height:480.0}}}
    }
    #[test] fn unique_identity() {
        let w=geo(100,42,"fixture",10.0);
        assert_eq!(unique_match(&w,&[w.clone()]),Some(0));
        assert_eq!(unique_match(&w,&[w.clone(),geo(100,43,"fixture",10.5)]),None);
        assert_eq!(unique_match(&w,&[w.clone(),geo(101,43,"fixture",10.0)]),Some(0));
        assert_eq!(unique_match(&w,&[geo(100,43,"different",10.0)]),None);
        assert_eq!(unique_match(&w,&[geo(100,43,"fixture",12.0)]),None);
    }
    #[test] fn geometry_bounds() {
        let min=Size{width:300.0,height:200.0};
        let max=Size{width:1800.0,height:1200.0};
        assert!(permitted_size(Size{width:900.0,height:600.0},min,max));
        assert!(!permitted_size(Size{width:1801.0,height:600.0},min,max));
        assert!(!permitted_size(Size{width:f64::NAN,height:600.0},min,max));
    }
    #[test] fn original_requires_own_fit_current_revision_and_no_external_drift() {
        let size=Size{width:800.0,height:600.0};
        let min=Size{width:60.0,height:60.0};
        let max=Size{width:3840.0,height:2160.0};
        let mut original=OriginalSize::new(size,min,max);
        assert!(original.supported());
        assert_eq!(original.restore(1),None);
        original.fitted(2);
        assert_eq!(original.restore(1),None);
        assert_eq!(original.restore(2),Some(size));
        original.restored();
        assert_eq!(original.restore(2),None);
        original.fitted(3);
        original.drift();
        original.fitted(4);
        assert_eq!(original.restore(3),None);
        assert_eq!(original.restore(4),None);
        assert!(!OriginalSize::new(Size{width:4000.0,height:600.0},min,max).supported());
    }
    #[test] fn no_stretch() {
        assert_eq!(proportional_capture_size(6000,1000),Some((3840,640)));
        assert_eq!(proportional_capture_size(1000,4000),Some((540,2160)));
        assert_eq!(proportional_capture_size(500,400),Some((500,400)));
        assert_eq!(proportional_capture_size(0,400),None);
    }
}
