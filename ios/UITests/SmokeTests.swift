import XCTest

/// Walks the main paths with sample content and keeps a screenshot of each.
@MainActor
final class SmokeTests: XCTestCase {
    override func setUp() async throws { continueAfterFailure = false }

    override func tearDown() async throws {
        if let run = testRun, !run.hasSucceeded { keepScreenshot("failed-\(name.filter(\.isLetter))") }
    }

    private let firstTitle = "Why the second draft is the honest one"

    private func openFirstArticle(in app: XCUIApplication) {
        let row = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", firstTitle)).firstMatch
        let title = app.staticTexts[firstTitle].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10) || title.exists)
        if row.exists { row.tap() } else { title.tap() }
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 10))
    }

    private func launch(layout: String = "magazine", keepFolderExpansion: Bool = false, _ extra: String...) -> XCUIApplication {
        let app = XCUIApplication()
        // A launch argument overrides writes to the same UserDefaults key.
        let expansion = keepFolderExpansion ? [] : ["-expandedFolders", ""]
        app.launchArguments = ["-demo", "-layout", layout, "-hideShorts", "NO", "-showShortsFeeds", ""] + expansion + extra
        app.launch()
        return app
    }

    private func keepScreenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func tab(_ name: String, in app: XCUIApplication) -> XCUIElement {
        // iPad can expose floating tab buttons outside the tab bar.
        let tabButton = app.tabBars.buttons[name].firstMatch
        return tabButton.exists ? tabButton : app.buttons[name].firstMatch
    }

    func testOfflineSaveSurvivesIncrementalSync() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "NO", "-demoIncrementalSync")
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 10))
        openFirstArticle(in: app)
        XCTAssertTrue(app.webViews.staticTexts["Start with the decision"].firstMatch.waitForExistence(timeout: 10))

        let toolbarSave = app.toolbars.buttons["Read Later"].firstMatch
        let save = toolbarSave.exists ? toolbarSave : app.buttons["Read Later"].firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 5))
        save.tap()
        XCTAssertTrue(app.buttons["Remove from Read Later"].firstMatch.waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 5))

        let saved = tab("Read Later", in: app)
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        saved.tap()
        XCTAssertTrue(app.navigationBars["Read Later"].waitForExistence(timeout: 5))

        // Only the incoming row has this title, and only pending replay keeps it saved.
        let updatedTitle = "The second draft revisited"
        let row = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", updatedTitle)).firstMatch
        let title = app.staticTexts[updatedTitle].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10) || title.exists)
        if row.exists { row.tap() } else { title.tap() }
        XCTAssertTrue(app.webViews.staticTexts["Start with the decision"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Remove from Read Later"].firstMatch.waitForExistence(timeout: 5))
    }

    func testReadSaveAndUndo() {
        let app = launch("-startPage", "today")
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 10))
        keepScreenshot("today")

        openFirstArticle(in: app)
        XCTAssertTrue(app.webViews.staticTexts["Start with the decision"].firstMatch.waitForExistence(timeout: 10))
        keepScreenshot("reader")
        XCTAssertTrue(app.buttons["Mark as Unread"].waitForExistence(timeout: 5))
        app.buttons["Read Later"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Remove from Read Later"].waitForExistence(timeout: 5))

        // Swipe the visible page. The pager can preload the next web view before selection.
        app.swipeLeft()
        XCTAssertTrue(app.buttons["Remove from Read Later"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Read Later"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.webViews.staticTexts["Small type, large consequences"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Mark as Unread"].waitForExistence(timeout: 5))
        keepScreenshot("reader-next")
        // The previous page is still loaded off screen, so swipe the app rather than a web view.
        app.swipeUp()
        app.swipeUp()
        keepScreenshot("reader-end")
        app.navigationBars.buttons.firstMatch.tap()

        app.buttons["Mark as Read"].firstMatch.tap()
        app.buttons["Mark Shown as Read (11)"].tap()
        XCTAssertTrue(app.buttons["Undo"].waitForExistence(timeout: 5))
        keepScreenshot("undo")
        app.buttons["Undo"].tap()
        XCTAssertTrue(app.buttons["Undo"].waitForNonExistence(timeout: 5))
    }

    func testFullArticleKeepsTheFeedTextAndSurvivesFailedRefresh() {
        let app = launch("-startPage", "today", "-demo-full-text")
        openFirstArticle(in: app)
        func tap(_ label: String) {
            let button = app.buttons[label]
            XCTAssertTrue(button.waitForExistence(timeout: 5), "Missing \(label)")
            XCTAssertTrue(
                button.wait(for: \.isHittable, toEqual: true, timeout: 10),
                "Cannot tap \(label) at \(button.frame) in \(app.frame), navigation bar \(app.navigationBars.firstMatch.frame)"
            )
            button.tap()
        }
        tap("Load Full Article")
        XCTAssertTrue(app.buttons["Show Feed Text"].waitForExistence(timeout: 5))
        let extra = app.webViews.staticTexts["The rest of the story"].firstMatch
        XCTAssertTrue(extra.waitForExistence(timeout: 10))
        keepScreenshot("full-article")
        tap("Show Feed Text")
        XCTAssertTrue(extra.waitForNonExistence(timeout: 5))
        tap("Show Full Article")
        XCTAssertTrue(extra.waitForExistence(timeout: 5))
        tap("Full Article Options")
        tap("Refresh Full Article")
        XCTAssertTrue(app.staticTexts["The publisher is offline."].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(extra.exists)

        // The pager preloads adjacent web views. Only the selected page owns the control bar.
        let load = app.buttons["Load Full Article"]
        let showFeed = app.buttons["Show Feed Text"]
        app.swipeLeft()
        if !load.waitForExistence(timeout: 5), showFeed.exists, showFeed.isHittable {
            // The first page is still selected. Drag past the paging midpoint.
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.55))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.55))
            start.press(forDuration: 0.1, thenDragTo: end)
        }
        XCTAssertTrue(load.wait(for: \.isHittable, toEqual: true, timeout: 10))
        let secondTitle = "Small type, large consequences"
        let second = app.webViews.containing(.staticText, identifier: secondTitle).firstMatch
        XCTAssertTrue(second.staticTexts[secondTitle].wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertFalse(app.staticTexts["The publisher is offline."].firstMatch.exists)
        XCTAssertFalse(second.staticTexts["The rest of the story"].exists)
        app.swipeRight()
        XCTAssertTrue(showFeed.wait(for: \.isHittable, toEqual: true, timeout: 10))
        XCTAssertTrue(extra.wait(for: \.isHittable, toEqual: true, timeout: 10))
    }

    func testTodayMarkReadOffersShownAndAllUnreadCounts() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "NO")
        let menu = app.navigationBars["Today"].buttons["Mark as Read"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        XCTAssertFalse(app.buttons["Older Than a Day"].exists)
        XCTAssertFalse(app.buttons["Older Than a Week"].exists)
        XCTAssertTrue(app.buttons["Mark All Today as Read (28)"].exists)
        app.buttons["Mark Shown as Read (13)"].tap()
        XCTAssertTrue(app.staticTexts["13 articles marked read"].waitForExistence(timeout: 5))

        menu.tap()
        XCTAssertFalse(app.buttons["Mark Shown as Read (0)"].isEnabled)
        app.buttons["Mark All Today as Read (15)"].tap()
        XCTAssertTrue(app.staticTexts["15 articles marked read"].waitForExistence(timeout: 5))
        XCTAssertFalse(menu.isEnabled)

        app.buttons["Undo"].tap()
        menu.tap()
        XCTAssertTrue(app.buttons["Mark All Today as Read (15)"].exists)
        XCTAssertFalse(app.buttons["Mark Shown as Read (0)"].isEnabled)
    }

    func testTodayKeepsItsRowsAfterReading() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "NO")
        let row = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", firstTitle)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        openFirstArticle(in: app)
        XCTAssertTrue(app.buttons["Mark as Unread"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()

        XCTAssertTrue(row.waitForExistence(timeout: 5))
        app.navigationBars["Today"].buttons["Mark as Read"].tap()
        XCTAssertTrue(app.buttons["Mark Shown as Read (12)"].exists)
        XCTAssertTrue(app.buttons["Mark All Today as Read (27)"].exists)
    }

    func testTodayKeepsPreviewsWhenReturningFromAnotherTab() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "NO")
        let menu = app.navigationBars["Today"].buttons["Mark as Read"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        app.buttons["Mark Shown as Read (13)"].tap()

        tab("Feeds", in: app).tap()
        XCTAssertTrue(app.navigationBars["Feeds"].waitForExistence(timeout: 5))
        tab("Today", in: app).tap()
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        XCTAssertTrue(app.buttons["Mark All Today as Read (15)"].exists)
        let shown = app.buttons["Mark Shown as Read (0)"]
        XCTAssertTrue(shown.exists)
        XCTAssertFalse(shown.isEnabled)
    }

    func testTodayPreviewsStayUnreadWhenMarkOnScrollIsEnabled() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "YES")
        let menu = app.navigationBars["Today"].buttons["Mark as Read"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        let everything = app.buttons["Everything from Today"]
        for _ in 0..<5 where !everything.isHittable { app.swipeUp() }
        XCTAssertTrue(everything.isHittable)

        menu.tap()
        XCTAssertTrue(app.buttons["Mark Shown as Read (13)"].exists)
        XCTAssertTrue(app.buttons["Mark All Today as Read (28)"].exists)
    }

    func testEverythingFromTodayMarksReadWhileScrolling() {
        let app = launch(layout: "titles", "-startPage", "today", "-markOnScroll", "YES")
        let menu = app.navigationBars["Today"].buttons["Mark as Read"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        let everything = app.buttons["Everything from Today"]
        for _ in 0..<5 where !everything.isHittable { app.swipeUp() }
        everything.tap()

        // Both navigation bars say Today. The stream also has View Options.
        XCTAssertTrue(app.buttons["View Options"].waitForExistence(timeout: 5))
        app.swipeUp()
        app.swipeUp()
        app.navigationBars["Today"].buttons["BackButton"].tap()

        menu.tap()
        let all = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Mark All Today as Read (")).firstMatch
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertNotEqual(all.label, "Mark All Today as Read (28)")
    }

    func testPassiveLaunchSyncAndResumeKeepArticlesUnread() {
        let app = launch(layout: "titles", "-startPage", "all", "-markOnScroll", "YES", "-demoPassiveSync")
        func waitForHeadline(_ title: String) {
            let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10) || app.staticTexts[title].exists)
        }
        waitForHeadline("The second draft revisited")
        XCUIDevice.shared.press(.home)
        app.activate()
        waitForHeadline("The second draft after resume")

        tab("Today", in: app).tap()
        let menu = app.navigationBars["Today"].buttons["Mark as Read"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        XCTAssertTrue(app.buttons["Mark All Today as Read (28)"].exists)
    }

    func testDefaultAllIncludesTechAndFoodInChronologicalOrder() {
        let app = launch(layout: "titles", "-markOnScroll", "NO")
        let all = app.navigationBars["All Articles"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        XCTAssertTrue(tab("All", in: app).isSelected)

        // The first article's feed belongs to two folders. It must appear only once.
        let shared = app.buttons.matching(identifier: "stream-article-a0")
        let tech = app.buttons["stream-article-a2"]
        let alreadyRead = app.buttons["stream-article-a3"]
        let food = app.buttons["stream-article-a4"]
        XCTAssertEqual(shared.count, 1)
        XCTAssertTrue(tech.exists)
        XCTAssertTrue(alreadyRead.exists)
        XCTAssertTrue(food.exists)
        XCTAssertLessThan(shared.firstMatch.frame.minY, tech.frame.minY)
        XCTAssertLessThan(tech.frame.minY, alreadyRead.frame.minY)
        XCTAssertLessThan(alreadyRead.frame.minY, food.frame.minY)
        keepScreenshot("all")

        tab("Feeds", in: app).tap()
        XCTAssertTrue(app.staticTexts["Recently Read"].waitForExistence(timeout: 5))
        keepScreenshot("feeds")
        let techFolder = app.descendants(matching: .any)["folder-Tech"].firstMatch
        for _ in 0..<3 where !techFolder.isHittable { app.swipeUp() }
        XCTAssertTrue(techFolder.isHittable)
        techFolder.tap()
        XCTAssertTrue(app.navigationBars["Tech"].waitForExistence(timeout: 5))
        XCTAssertEqual(shared.count, 1)
        XCTAssertTrue(tech.exists)
        XCTAssertFalse(food.exists)

        tab("All", in: app).tap()
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertEqual(shared.count, 1)
        XCTAssertTrue(tech.exists)
        XCTAssertTrue(alreadyRead.exists)
        XCTAssertTrue(food.exists)
    }

    func testExplicitStartPageChoicesStillOpenTheirTabs() {
        for (choice, title) in [("today", "Today"), ("feeds", "Feeds"), ("readLater", "Read Later"), ("all", "All Articles")] {
            let app = launch("-startPage", choice)
            XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 5))
            app.terminate()
        }
    }

    private func cancelRemoval(_ action: String, on page: String, in app: XCUIApplication) {
        let cancel = app.buttons["Cancel"]
        if cancel.waitForExistence(timeout: 1) {
            cancel.tap()
        } else if app.otherElements["PopoverDismissRegion"].exists {
            app.otherElements["PopoverDismissRegion"].tap()
        } else {
            // Tap the center of the window to dismiss a popover confirmation dialog.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        XCTAssertTrue(app.buttons[action].waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars[page].exists)
    }

    func testFolderNavigationAndExpansion() {
        let app = launch(keepFolderExpansion: true)
        tab("Feeds", in: app).tap()
        app.swipeUp()
        let collapse = app.buttons["Collapse Food"]
        if collapse.exists { collapse.tap() }

        let folder = app.descendants(matching: .any)["folder-Food"].firstMatch
        let feed = app.staticTexts["Corner Table"]
        let expand = app.buttons["Expand Food"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        XCTAssertFalse(feed.exists)

        expand.tap()
        XCTAssertTrue(feed.waitForExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["Feeds"].exists)
        collapse.tap()
        XCTAssertTrue(feed.waitForNonExistence(timeout: 5))

        folder.tap()
        XCTAssertTrue(app.navigationBars["Food"].waitForExistence(timeout: 5))
        app.buttons["More Options"].tap()
        app.buttons["Delete Folder…"].tap()
        XCTAssertTrue(app.staticTexts[
            "Only feeds unique to this folder are unfollowed. Articles you saved, annotated or put on a board are kept."
        ].waitForExistence(timeout: 5))
        cancelRemoval("Delete Folder", on: "Food", in: app)

        app.navigationBars["Food"].buttons["Feeds"].tap()
        XCTAssertTrue(folder.wait(for: \.isHittable, toEqual: true, timeout: 10))
        let delete = app.buttons["Delete"].firstMatch
        folder.swipeLeft()
        if !delete.waitForExistence(timeout: 3) { folder.swipeLeft() }
        XCTAssertTrue(delete.wait(for: \.isHittable, toEqual: true, timeout: 5))
        delete.tap()
        XCTAssertTrue(app.buttons["Delete Folder"].waitForExistence(timeout: 5))
        cancelRemoval("Delete Folder", on: "Feeds", in: app)
        XCTAssertTrue(folder.exists)
    }

    func testSharedArticleSavedInSecondaryFolder() {
        let app = launch(layout: "titles", "-unreadOnly.folder:Design", "NO")
        tab("Feeds", in: app).tap()
        app.swipeUp()
        app.descendants(matching: .any)["folder-Tech"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Tech"].waitForExistence(timeout: 5))
        openFirstArticle(in: app)
        app.buttons["Read Later"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Remove from Read Later"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.firstMatch.tap()
        app.navigationBars["Tech"].buttons["Feeds"].tap()
        app.descendants(matching: .any)["folder-Design"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Design"].waitForExistence(timeout: 5))
        openFirstArticle(in: app)
        XCTAssertTrue(app.buttons["Remove from Read Later"].waitForExistence(timeout: 5))
    }

    func testSharedFeedRemovalChoices() {
        let app = launch(keepFolderExpansion: true, "-expandedFolders", "Tech")
        tab("Feeds", in: app).tap()
        app.swipeUp()
        let feed = app.staticTexts["Interface Notes"].firstMatch
        XCTAssertTrue(feed.waitForExistence(timeout: 5))
        feed.press(forDuration: 1)
        XCTAssertTrue(app.buttons["Unfollow Everywhere…"].waitForExistence(timeout: 5))
        app.buttons["Remove from Tech…"].tap()
        XCTAssertTrue(app.staticTexts["Remove “Interface Notes” from “Tech”?"].waitForExistence(timeout: 5))
        cancelRemoval("Remove from Folder", on: "Feeds", in: app)
        feed.press(forDuration: 1)
        app.buttons["Unfollow Everywhere…"].tap()
        XCTAssertTrue(app.buttons["Unfollow Everywhere"].waitForExistence(timeout: 5))
        cancelRemoval("Unfollow Everywhere", on: "Feeds", in: app)
    }

    func testUnfollowFeedFromStream() {
        let app = launch(keepFolderExpansion: true)
        tab("Feeds", in: app).tap()
        app.swipeUp()
        let collapse = app.buttons["Collapse Food"]
        if collapse.exists { collapse.tap() }

        let expand = app.buttons["Expand Food"]
        XCTAssertTrue(expand.waitForExistence(timeout: 5))
        expand.tap()
        let feed = app.staticTexts["Corner Table"]
        XCTAssertTrue(feed.waitForExistence(timeout: 5))
        feed.tap()
        XCTAssertTrue(app.navigationBars["Corner Table"].waitForExistence(timeout: 5))
        app.buttons["More Options"].tap()
        app.buttons["Unfollow…"].tap()
        XCTAssertTrue(app.staticTexts["Unfollow “Corner Table”?"].waitForExistence(timeout: 5))

        // The sample library has no server. A failed request must leave the stream open.
        app.buttons["Unfollow"].tap()
        let failure = app.alerts["That Didn’t Work"]
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        failure.buttons["OK"].tap()
        XCTAssertTrue(app.navigationBars["Corner Table"].exists)
    }

    func testFullSwipeSavesAndMarksRead() {
        let app = launch(layout: "titles", "-markOnScroll", "NO")
        // A list that was already open must still show what is saved later.
        tab("Read Later", in: app).tap()
        XCTAssertTrue(app.navigationBars["Read Later"].waitForExistence(timeout: 10))
        tab("All", in: app).tap()
        XCTAssertTrue(app.navigationBars["All Articles"].waitForExistence(timeout: 5))
        let row = app.cells.containing(NSPredicate(format: "label CONTAINS %@", firstTitle)).firstMatch
        let target = row.exists ? row : app.cells.firstMatch
        target.swipeRight()
        if app.buttons["Save"].exists { app.buttons["Save"].tap() }
        target.swipeLeft()
        if app.buttons["Read"].exists { app.buttons["Read"].tap() }
        keepScreenshot("swiped")
        tab("Read Later", in: app).tap()
        XCTAssertTrue(app.navigationBars["Read Later"].waitForExistence(timeout: 5))
        XCTAssertTrue(
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", firstTitle)).firstMatch.exists)
    }

    func testCardsAndSettings() {
        let app = launch(layout: "cards", "-startPage", "today")
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 10))
        keepScreenshot("cards")
        tab("Feeds", in: app).tap()
        app.buttons["Settings"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        keepScreenshot("settings")
    }

    func testHidingShortsWithAnException() {
        let app = launch(keepFolderExpansion: true)
        tab("Feeds", in: app).tap()
        app.buttons["Settings"].firstMatch.tap()
        let hide = app.switches["Hide YouTube Shorts"].firstMatch
        XCTAssertTrue(hide.waitForExistence(timeout: 5))
        // The row is one element; the control that reacts to a tap is the switch inside it.
        hide.switches.firstMatch.tap()
        XCTAssertEqual(hide.value as? String, "1")
        keepScreenshot("hide-shorts")
        app.buttons["Done"].firstMatch.tap()

        app.swipeUp()
        let feed = app.staticTexts["Tiny Kitchens"]
        if !feed.exists { app.buttons["Expand Video"].tap() }
        XCTAssertTrue(feed.waitForExistence(timeout: 5))
        feed.tap()
        XCTAssertTrue(app.staticTexts["Shorts Are Hidden"].waitForExistence(timeout: 5))
        keepScreenshot("shorts-hidden")
        app.buttons["Show Shorts"].firstMatch.tap()
        let short = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "One pan in thirty seconds")).firstMatch
        XCTAssertTrue(short.waitForExistence(timeout: 5))

        app.buttons["More Options"].tap()
        app.buttons["Show Shorts"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Shorts Are Hidden"].waitForExistence(timeout: 5))
    }

    func testFeedsWithProblemsCanBeRetriedOrUnfollowed() {
        let app = launch()
        tab("Feeds", in: app).tap()
        app.buttons["Settings"].firstMatch.tap()
        let row = app.staticTexts["Feeds With Problems"].firstMatch
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 5))
        for _ in 0..<3 where !row.isHittable { app.swipeUp() }
        row.tap()
        XCTAssertTrue(app.navigationBars["Feeds With Problems"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Retry All"].exists)
        let feed = app.staticTexts["Compiler Weekly"].firstMatch
        XCTAssertTrue(feed.exists)
        keepScreenshot("feed-problems")
        feed.swipeLeft()
        XCTAssertTrue(app.buttons["Retry"].waitForExistence(timeout: 5))
        app.buttons["Unfollow"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Unfollow “Compiler Weekly”?"].waitForExistence(timeout: 5))
    }

    func testSearchFindsFeedsAndArticles() {
        let app = launch()
        tab("Search", in: app).tap()
        let field = app.searchFields.firstMatch
        // Compact iPad layouts can collapse the field into a navigation bar button.
        let expand = app.navigationBars["Search"].buttons["Search"]
        if !field.waitForExistence(timeout: 2), expand.waitForExistence(timeout: 5), !field.exists {
            expand.tap()
        }
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("soup")
        XCTAssertTrue(app.staticTexts["Articles"].waitForExistence(timeout: 5))
        keepScreenshot("search")
    }

    func testLargestTextInDarkMode() async {
        let app = launch(
            "-startPage", "today", "-appearance", "dark", "-UIPreferredContentSizeCategoryName",
            "UICTContentSizeCategoryAccessibilityXXXL")
        XCTAssertTrue(app.cells.firstMatch.waitForExistence(timeout: 10))
        keepScreenshot("today-largest-dark")
        openFirstArticle(in: app)
        XCTAssertTrue(app.webViews.staticTexts[firstTitle].firstMatch.waitForExistence(timeout: 10))
        // The text reaches accessibility slightly before it is painted.
        try? await Task.sleep(for: .seconds(1))
        keepScreenshot("reader-largest-dark")
    }
}
