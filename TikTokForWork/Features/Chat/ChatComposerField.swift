import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A multiline chat input. UIKit owns the insertion point and text paste.
struct ChatComposerField: View {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    let maxLines: Int
    let onPasteImages: (([ChatPhotos.Source]) -> Void)?

    var body: some View {
        Editor(field: self)
            .overlay(alignment: .leading) {
                if text.isEmpty {
                    Text(placeholder).lineLimit(1).padding(.horizontal, 16)
                        .foregroundStyle(Color(uiColor: .placeholderText))
                        .allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .glassPanel(cornerRadius: 22, interactive: true)
    }

    private struct Editor: UIViewRepresentable {
        let field: ChatComposerField

        func makeUIView(context: Context) -> Input {
            let input = Input()
            input.delegate = input
            input.backgroundColor = .clear
            input.font = .preferredFont(forTextStyle: .body)
            input.adjustsFontForContentSizeCategory = true
            input.textContainerInset = UIEdgeInsets(top: 11, left: 16, bottom: 11, right: 16)
            input.textContainer.lineFragmentPadding = 0
            input.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            return input
        }

        func updateUIView(_ input: Input, context: Context) {
            input.field = field
            input.accessibilityLabel = field.placeholder
            // Replacing identical text would move the cursor and interrupt IME composition.
            if input.text != field.text && input.markedTextRange == nil { input.text = field.text }
            if field.focused && !input.isFirstResponder { input.becomeFirstResponder() }
        }

        func sizeThatFits(_ proposal: ProposedViewSize, uiView: Input, context: Context) -> CGSize? {
            guard let width = proposal.width, width.isFinite, let font = uiView.font else { return nil }
            let height = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
            let padding = uiView.textContainerInset.top + uiView.textContainerInset.bottom
            let cap = ceil(font.lineHeight * CGFloat(field.maxLines)) + padding
            return CGSize(width: width, height: min(cap, max(ceil(font.lineHeight) + padding, height)))
        }
    }

    final class Input: UITextView, UITextViewDelegate {
        var field: ChatComposerField?
        var imagePasteboard = UIPasteboard.general

        func textViewDidChange(_ textView: UITextView) { field?.text = textView.text }
        func textViewDidBeginEditing(_ textView: UITextView) { field?.focused = true }
        func textViewDidEndEditing(_ textView: UITextView) { field?.focused = false }

        override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
            // Checking availability should never read the clipboard contents.
            if action == #selector(paste(_:)), field?.onPasteImages != nil, imagePasteboard.hasImages { return true }
            return super.canPerformAction(action, withSender: sender)
        }

        override func paste(_ sender: Any?) {
            if let attach = field?.onPasteImages, imagePasteboard.hasImages {
                let images = imagePasteboard.itemProviders
                    .filter { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }
                if !images.isEmpty {
                    attach(images.map(ChatPhotos.Source.pasted))
                    return
                }
            }
            super.paste(sender)
        }
    }
}
