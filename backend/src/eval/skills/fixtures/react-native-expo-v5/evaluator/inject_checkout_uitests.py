"""Deterministic injector for the evaluator-owned checkout UI-test target.

Expo prebuild has no UI-test target hook, so after prebuild the runtime
rewrites the generated pbxproj + scheme to add a `KoryCheckoutUITests`
ui-testing bundle (TEST_TARGET_NAME = app target) mirroring the
ios-swiftui-v5 evaluator pattern. Bundle/product ids are deterministic
constants; the test bundle id derives from the run's app bundle id.
Run directly for a manual proof: inject_checkout_uitests.py <iosDir> <appBundleId>
"""
import re
import sys
from pathlib import Path

IDS = {
    'buildfile': 'AA1000000000000000000001',
    'fileref': 'AA1000000000000000000002',
    'productref': 'AA1000000000000000000003',
    'sources': 'AA1000000000000000000004',
    'group': 'AA1000000000000000000005',
    'target': 'AA1000000000000000000006',
    'proxy': 'AA1000000000000000000007',
    'dep': 'AA1000000000000000000008',
    'configDebug': 'AA1000000000000000000009',
    'configRelease': 'AA1000000000000000000010',
    'configList': 'AA1000000000000000000011',
}
APP_TARGET = '13B07F861A680F5B00A75B9A'
PROJECT = '83CBB9F71A601CBA00E9B192'
MAIN_GROUP = '83CBB9F61A601CBA00E9B192'
PRODUCTS_GROUP = '83CBBA001A601CBA00E9B192'


def inject(ios_dir: Path, app_bundle_id: str) -> tuple[str, str]:
    proj_dir = ios_dir / 'koryexpoeval.xcodeproj'
    pbx = proj_dir / 'project.pbxproj'
    text = pbx.read_text()
    test_bid = app_bundle_id + '.uitests'

    def before(marker: str, snippet: str) -> None:
        nonlocal text
        assert marker in text, f'missing marker: {marker}'
        text = text.replace(marker, snippet + marker, 1)

    before('/* End PBXBuildFile section */',
           f"\t\t{IDS['buildfile']} /* CheckoutUITests.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {IDS['fileref']} /* CheckoutUITests.swift */; }};\n")
    before('/* End PBXFileReference section */',
           f"\t\t{IDS['fileref']} /* CheckoutUITests.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = CheckoutUITests.swift; path = CheckoutUITests.swift; sourceTree = \"<group>\"; }};\n"
           f"\t\t{IDS['productref']} /* KoryCheckoutUITests.xctest */ = {{isa = PBXFileReference; explicitFileType = wrapper.cfbundle; includeInIndex = 0; path = KoryCheckoutUITests.xctest; sourceTree = BUILT_PRODUCTS_DIR; }};\n")
    before('/* End PBXGroup section */',
           f"\t\t{IDS['group']} /* KoryCheckoutUITests */ = {{\n"
           f"\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\t{IDS['fileref']} /* CheckoutUITests.swift */,\n\t\t\t);\n"
           f"\t\t\tname = KoryCheckoutUITests;\n\t\t\tpath = KoryCheckoutUITests;\n\t\t\tsourceTree = \"<group>\";\n\t\t}};\n")

    m = re.search(rf"({MAIN_GROUP} = \{{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = \(\n)", text)
    assert m, 'main group'
    text = text[:m.end(1)] + f"\t\t\t\t{IDS['group']} /* KoryCheckoutUITests */,\n" + text[m.end(1):]

    m = re.search(rf"({PRODUCTS_GROUP} /\* Products \*/ = \{{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = \(\n)", text)
    assert m, 'products group'
    text = text[:m.end(1)] + f"\t\t\t\t{IDS['productref']} /* KoryCheckoutUITests.xctest */,\n" + text[m.end(1):]

    before('/* End PBXSourcesBuildPhase section */',
           f"\t\t{IDS['sources']} /* Sources */ = {{\n\t\t\tisa = PBXSourcesBuildPhase;\n\t\t\tbuildActionMask = 2147483647;\n\t\t\tfiles = (\n\t\t\t\t{IDS['buildfile']} /* CheckoutUITests.swift in Sources */,\n\t\t\t);\n\t\t\trunOnlyForDeploymentPostprocessing = 0;\n\t\t}};\n")

    proxy_marker = '/* End PBXContainerItemProxy section */' if 'PBXContainerItemProxy' in text else '/* End PBXNativeTarget section */'
    before(proxy_marker,
           f"\t\t{IDS['proxy']} /* PBXContainerItemProxy */ = {{\n\t\t\tisa = PBXContainerItemProxy;\n\t\t\tcontainerPortal = {PROJECT} /* Project object */;\n\t\t\tproxyType = 1;\n\t\t\tremoteGlobalIDString = {APP_TARGET};\n\t\t\tremoteInfo = koryexpoeval;\n\t\t}};\n"
           if 'PBXContainerItemProxy' not in text else '')
    dep_marker = '/* End PBXTargetDependency section */' if 'PBXTargetDependency' in text else '/* End PBXNativeTarget section */'
    before(dep_marker,
           f"\t\t{IDS['dep']} /* PBXTargetDependency */ = {{\n\t\t\tisa = PBXTargetDependency;\n\t\t\ttarget = {APP_TARGET} /* koryexpoeval */;\n\t\t\ttargetProxy = {IDS['proxy']} /* PBXContainerItemProxy */;\n\t\t}};\n"
           if 'PBXTargetDependency' not in text else '')

    before('/* End PBXNativeTarget section */',
           f"\t\t{IDS['target']} /* KoryCheckoutUITests */ = {{\n"
           f"\t\t\tisa = PBXNativeTarget;\n"
           f"\t\t\tbuildConfigurationList = {IDS['configList']} /* Build configuration list for PBXNativeTarget \"KoryCheckoutUITests\" */;\n"
           f"\t\t\tbuildPhases = (\n\t\t\t\t{IDS['sources']} /* Sources */,\n\t\t\t);\n"
           f"\t\t\tbuildRules = ();\n"
           f"\t\t\tdependencies = (\n\t\t\t\t{IDS['dep']} /* PBXTargetDependency */,\n\t\t\t);\n"
           f"\t\t\tname = KoryCheckoutUITests;\n\t\t\tproductName = KoryCheckoutUITests;\n"
           f"\t\t\tproductReference = {IDS['productref']} /* KoryCheckoutUITests.xctest */;\n"
           f"\t\t\tproductType = \"com.apple.product-type.bundle.ui-testing\";\n\t\t}};\n")

    m = re.search(rf"(\t\t\ttargets = \(\n)(\t\t\t\t{APP_TARGET} /\* koryexpoeval \*\/,)", text)
    assert m, 'targets list'
    text = text[:m.end(1)] + m.group(2) + f"\n\t\t\t\t{IDS['target']} /* KoryCheckoutUITests */," + text[m.end(2):]

    def cfg(name: str) -> str:
        cid = IDS['configDebug'] if name == 'Debug' else IDS['configRelease']
        return (f"\t\t{cid} /* {name} */ = {{\n"
                f"\t\t\tisa = XCBuildConfiguration;\n"
                f"\t\t\tbuildSettings = {{\n"
                f"\t\t\t\tCODE_SIGNING_ALLOWED = NO;\n"
                f"\t\t\t\tGENERATE_INFOPLIST_FILE = YES;\n"
                f"\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 16.4;\n"
                f"\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = \"{test_bid}\";\n"
                f"\t\t\t\tPRODUCT_NAME = KoryCheckoutUITests;\n"
                f"\t\t\t\tSWIFT_VERSION = 5.0;\n"
                f"\t\t\t\tTARGETED_DEVICE_FAMILY = \"1,2\";\n"
                f"\t\t\t\tTEST_TARGET_NAME = koryexpoeval;\n"
                f"\t\t\t\tCURRENT_PROJECT_VERSION = 1;\n"
                f"\t\t\t}};\n\t\t\tname = {name};\n\t\t}};\n")

    before('/* End XCBuildConfiguration section */', cfg('Debug') + cfg('Release'))
    before('/* End XCConfigurationList section */',
           f"\t\t{IDS['configList']} /* Build configuration list for PBXNativeTarget \"KoryCheckoutUITests\" */ = {{\n"
           f"\t\t\tisa = XCConfigurationList;\n\t\t\tbuildConfigurations = (\n"
           f"\t\t\t\t{IDS['configDebug']} /* Debug */,\n\t\t\t\t{IDS['configRelease']} /* Release */,\n\t\t\t);\n"
           f"\t\t\tdefaultConfigurationIsVisible = 0;\n\t\t\tdefaultConfigurationName = Release;\n\t\t}};\n")
    pbx.write_text(text)

    sp = proj_dir / 'xcshareddata/xcschemes/koryexpoeval.xcscheme'
    scheme = sp.read_text()
    testable = (f'      <TestableReference\n'
                f'         skipped = "NO">\n'
                f'         <BuildableReference\n'
                f'            BuildableIdentifier = "primary"\n'
                f'            BlueprintIdentifier = "{IDS["target"]}"\n'
                f'            BuildableName = "KoryCheckoutUITests.xctest"\n'
                f'            BlueprintName = "KoryCheckoutUITests"\n'
                f'            ReferencedContainer = "container:koryexpoeval.xcodeproj">\n'
                f'         </BuildableReference>\n'
                f'      </TestableReference>\n')
    idx = scheme.find('</Testables>')
    assert idx >= 0, 'scheme Testables'
    scheme = scheme[:idx] + testable + scheme[idx:]
    sp.write_text(scheme)
    return pbx.read_text(), scheme


if __name__ == '__main__':
    src = Path(__file__).resolve().parent / 'CheckoutUITests.swift'
    ios = Path(sys.argv[1])
    dest = ios / 'KoryCheckoutUITests'
    dest.mkdir(parents=True, exist_ok=True)
    (dest / 'CheckoutUITests.swift').write_text(src.read_text())
    inject(ios, sys.argv[2])
    print('injected')
