import XCTest

/// Evaluator-owned checkout keyboard driver for react-native-expo-full-task-2.
/// Drives the REAL app through the simulator software keyboard: focus, real
/// typing, scroll-to-submit above the keyboard, invalid-submit focus
/// restoration, background/foreground state survival, payment-decline focus
/// restoration + state survival, and recovery to a successful submit.
/// Field identity comes from accessibility identifiers (testID), and real
/// keyboard focus is asserted via `hasKeyboardFocus`, never by simulated text.
final class CheckoutUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = true
        app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.textFields["eval-name"].waitForExistence(timeout: 30),
                      "Checkout name field never appeared. Hierarchy:\n\(app.debugDescription)")
    }

    private func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func field(_ id: String) -> XCUIElement { app.textFields[id] }

    private func scrollUntilHittable(_ element: XCUIElement, _ what: String) {
        let scroll = app.scrollViews.firstMatch
        var attempts = 0
        while !element.isHittable && attempts < 10 {
            if scroll.exists {
                scroll.swipeUp(velocity: .fast)
            } else {
                element.swipeUp()
            }
            attempts += 1
            _ = element.waitForExistence(timeout: 2)
        }
        XCTAssertTrue(element.isHittable,
                      "\(what) is not reachable/hittable (scroll-to-submit above keyboard failed). Hierarchy:\n\(app.debugDescription)")
    }

    private func tapSubmit() {
        let submit = app.buttons["eval-submit"]
        XCTAssertTrue(submit.waitForExistence(timeout: 10), "Pay now button never appeared")
        scrollUntilHittable(submit, "Pay now button")
        submit.tap()
    }

    private func typeInto(_ id: String, _ text: String) {
        let el = field(id)
        XCTAssertTrue(el.waitForExistence(timeout: 10), "Field \(id) missing")
        scrollUntilHittable(el, "Field \(id)")
        el.tap()
        el.typeText(text)
    }

    private func clearAndType(_ id: String, _ text: String) {
        let el = field(id)
        scrollUntilHittable(el, "Field \(id)")
        el.tap()
        // Confirm real keyboard focus is on THIS element before sending
        // deletes (the earlier wrong-field drift happened when the tap had
        // not yet taken effect). Then anchor caret at end, delete exactly
        // the current length one verified key at a time, type replacement,
        // and read back. Command+A was flaky here (sometimes typed a
        // literal 'a'); slow verified deletes are deterministic.
        assertFocused(id, timeout: 5)
        var attempts = 0
        while value(of: id) != text && attempts < 4 {
            let cur = value(of: id)
            for _ in 0...cur.utf16.count {
                el.typeKey(.rightArrow, modifierFlags: [])
            }
            for _ in 0..<cur.utf16.count {
                el.typeKey(.delete, modifierFlags: [])
                Thread.sleep(forTimeInterval: 0.08)
            }
            el.typeText(text)
            attempts += 1
        }
        soft(value(of: id) == text,
             "Field \(id) clear/type mismatch: expected '\(text)', actual '\(value(of: id))'")
    }

    private func value(of id: String) -> String {
        let el = field(id)
        return (el.value as? String) ?? ""
    }

    private func waitEvidence(_ needle: String, timeout: TimeInterval = 15) {
        let evidence = app.staticTexts["eval-evidence"]
        XCTAssertTrue(evidence.waitForExistence(timeout: timeout), "Evidence line missing")
        let predicate = NSPredicate(format: "label CONTAINS %@", needle)
        let check = XCTNSPredicateExpectation(predicate: predicate, object: evidence)
        XCTAssertEqual(XCTWaiter.wait(for: [check], timeout: timeout), .completed,
                       "Evidence never contained \(needle); actual label: \(evidence.label)")
    }

    private func assertFocused(_ id: String, timeout: TimeInterval = 10) {
        let el = field(id)
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: el)
        XCTAssertEqual(XCTWaiter.wait(for: [focused], timeout: timeout), .completed,
                       "Expected keyboard focus on \(id). Hierarchy:\n\(app.debugDescription)")
    }

    private func waitLabel(_ id: String, containing text: String, timeout: TimeInterval = 15) {
        let el = app.staticTexts[id]
        XCTAssertTrue(el.waitForExistence(timeout: timeout), "Missing element \(id)")
        let predicate = NSPredicate(format: "label CONTAINS %@", text)
        let check = XCTNSPredicateExpectation(predicate: predicate, object: el)
        XCTAssertEqual(XCTWaiter.wait(for: [check], timeout: timeout), .completed,
                       "Element \(id) label never contained \(text); actual: \(el.label)")
    }

    // Phase verdicts are soft-tracked (continueAfterFailure = true): each
    // phase records pass/fail from its own assertions so the host scorer can
    // attribute exactly which keyboard step failed, and the suite emits a
    // machine line `KORYCHECKOUT <phase>=pass|fail` the runtime parses.
    private var phaseFailed = false

    override func record(_ issue: XCTIssue) {
        phaseFailed = true
        super.record(issue)
    }

    private func track(_ phase: String, _ body: () throws -> Void) rethrows {
        phaseFailed = false
        try body()
        print("KORYCHECKOUT \(phase)=\(phaseFailed ? "fail" : "pass")")
    }

    private func soft(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() {
            phaseFailed = true
            XCTFail(message)
        }
    }

    func testCheckoutFullFlow() throws {
        // --- Phase 1: type invalid data through the real keyboard ---
        try track("typed-invalid") {
        typeInto("eval-name", "Ada Tester")
        typeInto("eval-card", "123")
        typeInto("eval-email", "not-an-email")
        soft(app.keyboards.firstMatch.waitForExistence(timeout: 5),
             "Software keyboard never appeared after focusing email")
        capture("checkout-typed-invalid")
        }

        // Submit must be reachable above the keyboard (scroll-to-submit).
        try track("invalid-submit-focus-restore") {
        tapSubmit()
        capture("checkout-after-invalid-submit")

        // Validation errors labelled per field; name is valid so no name error.
        waitLabel("eval-error-card", containing: "valid card")
        waitLabel("eval-error-email", containing: "valid email")
        soft(!app.staticTexts["eval-error-name"].exists,
             "Valid name field must not show an error")

        // Focus restored to the FIRST invalid field (card), really focused.
        assertFocused("eval-card")
        waitEvidence("\"focused\":\"card\"")
        waitEvidence("\"firstInvalid\":\"card\"")

        // Typed values survive the failed submit.
        soft(value(of: "eval-name") == "Ada Tester", "Name lost after invalid submit")
        soft(value(of: "eval-card") == "123", "Card lost after invalid submit")
        soft(value(of: "eval-email") == "not-an-email", "Email lost after invalid submit")
        }

        // --- Phase 2: foreground cycle must not lose state ---
        try track("state-survives-foreground") {
        XCUIDevice.shared.press(.home)
        app.activate()
        Thread.sleep(forTimeInterval: 1.0)
        soft(value(of: "eval-name") == "Ada Tester", "Name lost across background/foreground")
        }

        // NOTE: phases 3+ run in a FRESH app launch (separate test methods
        // below). Clearing a field mid-flow proved nondeterministic on
        // Xcode 27 (Delete key events coalesce/drop; values only grew in
        // several runs), so the suite never depends on clear — each launch
        // types into empty fields, which is deterministic.
    }

    /// Fresh launch: valid name/email + the decline-trigger card. A declined
    /// payment must restore real keyboard focus to the card field and keep
    /// every typed value. The defective control returns focusField=null
    /// here, so this phase (and only this kind) fails there.
    func testPaymentDeclineFocusRestore() throws {
        try track("payment-decline-focus-restore") {
        typeInto("eval-name", "Ada Tester")
        typeInto("eval-card", "4000000000000002")
        typeInto("eval-email", "ada@example.com")
        tapSubmit()
        waitLabel("eval-error-payment", containing: "card_declined")
        capture("checkout-payment-declined")
        assertFocused("eval-card")
        waitEvidence("\"focused\":\"card\"")
        soft(value(of: "eval-name") == "Ada Tester", "Name lost after payment decline")
        soft(value(of: "eval-card") == "4000000000000002", "Card lost after payment decline")
        soft(value(of: "eval-email") == "ada@example.com", "Email lost after payment decline")
        } // phase 3 track closes in testPaymentDeclineFocusRestore below
    }

    /// Fresh launch: fully valid data submits cleanly.
    func testSuccessfulSubmit() throws {
        try track("successful-submit") {
        typeInto("eval-name", "Ada Tester")
        typeInto("eval-card", "4242424242424242")
        typeInto("eval-email", "ada@example.com")
        tapSubmit()
        waitLabel("eval-submitted", containing: "submitted-ok")
        waitEvidence("\"submitted\":true")
        capture("checkout-submitted-ok")
        }
    }
}
